import type { AttachmentDraft, BrowserCommentDraftItem, ComposerDraft, ComposerMentionDraft, ConnectionProfile, LocalePreference, MachineCacheView, NewSessionLocalDraft, PendingExtensionSuggestionView, PendingExtensionUseView, PermissionMode, Theme } from "./model.js";
import { normalizeImageAnnotationStrokes, sameImageAnnotationStrokes, type ImageAnnotationStroke } from "./image-annotations.js";
import { shouldRecordDraftCheckpoint } from "@joko/connection-transport";
import { LocalOnlyDraft } from "@joko/contracts";
import { rendererValue, type RendererSection, type RendererValue, type RendererSnapshot } from "@joko/contracts";
import { homeUsageDashboardEnabled } from "./usage-dashboard-preferences.js";
import type { DraftCheckpoint } from "@joko/connection-transport";
import type { PendingPairedDraft, PairedDraftTask, PairedNewDraftOrigin, PendingPairedNewDraft, PairedNewDraftClear, PendingPairedNewDraftClear } from "./paired-draft-outbox.js";
import { offlineInboxProfileKeyPrefix, scheduleRunViewProfilePrefix, viewedPartnerConversationProfilePrefix,
  viewedPartnerReplyProfilePrefix, viewedTaskAttentionProfilePrefix } from "@joko/contracts";
import { endpointOrigin, normalizeEndpointTransport, rememberEndpointTransport, rememberEndpointTrust, retainIrohRelayRequest, retireEndpointTrust, selectEndpointTransport, trustedEndpointTransport, type RetainedIrohRelayRequest } from "@joko/connection-transport/trust";
import { builtinSkillIntentForText } from "./builtin-skill-intent.js";
import { savedTaskDeletion, type PendingTaskDeletion } from "./task-deletion-receipt.js";
import { validTaskInput, type PendingTaskInput, type TaskInputRecovery } from "./task-input-admission.js";
import type { WorktreeSparseProfileSelection } from "./model.js";
import { sameSparseProfile, validSparseProfile } from "@joko/contracts";
import { canCancelQueuedTaskCreation, type QueuedTaskCreation } from "./offline-task-creation.js";
import { setupGroupIds, type SetupGroupId, type SetupGroupOperation } from "./setup-migration.js";
import { normalizeBrowserCommentStyleChanges, normalizeBrowserCommentTarget, sanitizeBrowserCommentPageUrl } from "./browser-comment-draft.js";
import { extensionCommandInDraft, normalizeExtensionRecommendation, sameExtensionRecommendation } from "./extension-suggestion-handoff.js";
import { normalizeRecentProjects, normalizeStoredProjectPath, publishRecentProjectsChange, withRecentProject, withoutRecentProject, type RecentProject } from "./recent-projects.js";
import { machineCacheCanReplace, normalizeMachineCache, normalizeMachineSelection, type MachineSelection } from "./machine-federation.js";
import {
  isNavigationMode,
  NAVIGATION_DEFAULT_WIDTH,
  normalizeNavigationWidth,
  type NavigationMode
} from "./navigation-layout.js";
import { persistentWebSecretEncryptionAvailable, randomUuid, sha256HexSync } from "./web-crypto.js";
import { assertSavedConnectionOwner } from "./connection-owner.js";
import { newCaptureAddress, type CaptureDestination } from "./region-capture-composer.js";
import { desktopAppearanceFields, isDesktopAppearanceStoreId, isDesktopAppearanceValue, readDesktopAppearanceValues,
  readRendererPreferenceValues, rendererPreferenceCount, rendererPreferenceFields, type RendererPreferenceField, type RendererPreferenceValues,
  type DesktopAppearanceField, type DesktopAppearanceRequest, type DesktopAppearanceValues } from "@joko/contracts";
import type { PendingTaskSharingAction } from "./task-sharing.js";
import { extensionSettingsProfileKey, parsePendingExtensionSettingsOperation, sameExtensionSettingsOperation, type PendingExtensionSettingsOperation } from "./extension-settings-operation.js";
import { validTaskTeam, validTeamRecord, type TeamRecord, type TeamStorage } from "./new-task-team.js";
import { validSetupSkillOperation, type SetupSkillOperation } from "./setup-skill-migration.js";
import { validSetupExtensionOperation, type SetupExtensionOperation } from "./setup-extension-migration.js";
import { validSetupGitOperation, type SetupGitOperation } from "./setup-extension-git.js";
import { validSetupMcpOperation, type SetupMcpOperation } from "./setup-mcp-migration.js";
import { validSetupProviderOperation, type SetupProviderOperation } from "./setup-provider-migration.js";
import { composerDocumentIsEmpty, composerDocumentPlainText, emptyComposerDocument, normalizeComposerDocument } from "./composer-quote-document.js";
import { normalizeComposerInlineMentionRanges } from "./composer-mention-ranges.js";
import { normalizeSelectionQuoteDrafts } from "./selection-quote.js";
import { appendQuoteToComposerDocument } from "./composer-quote-document.js";
import type { PendingHistoryRewind, PendingMessageEdit, PendingMessageFork, PendingSideChatDraft } from "./model.js";
import { mergeRejectedComposerDraft } from "./composer-draft-recovery.js";
import { composerVoiceShortcutsConflict } from "./composer-voice-shortcut-conflict.js";
import { readVoiceInputPreferences } from "./voice-input-preferences.js";
import { currentAppShortcutPlatform, normalizeAppShortcutOverrides, type AppShortcutOverrides } from "./app-shortcuts.js";
import { mergeSetupAppShortcuts } from "./setup-app-shortcuts.js";
import {
  DEFAULT_APPEARANCE_PREFERENCES,
  normalizeAppearancePreferences,
  type AppearancePreferences
} from "./appearance-settings.js";
import { fontRoles, withoutPluginFonts, type FontRole, type PluginFontFiles } from "./appearance-typography.js";
import { publishAppearancePreferencesChange, sameAppearanceProjection } from "./appearance-preference-sync.js";
import {
  publishAppShortcutPreferencesChange,
  sameAppShortcutProjection
} from "./app-shortcut-preference-sync.js";
import {
  publishSessionNotificationPreferenceChange,
  sameSessionNotificationPreference
} from "./session-notification-preference-sync.js";
import { publishLocalePreferenceChange, sameLocalePreference } from "./locale-preference-sync.js";
import { publishConversationPreferencesChange, sameConversationPreferences } from "./conversation-preference-sync.js";
import {
  DEFAULT_SIDEBAR_DISPLAY_PREFERENCES,
  normalizeSidebarDisplayPreferences,
  normalizeSidebarOwnerLayouts,
  type SidebarDisplayPreferences,
  type SidebarOwnerLayouts
} from "./sidebar-layout.js";

import { parseDeviceAuthorizationDraft, type DeviceAuthorizationDraft } from '@joko/connection-transport/device-authorization';
import { connectionEntryOwnerKey, parseSavedConnectionEntries, type SavedConnectionEntries } from '@joko/connection-transport/entries';
const AUTHORIZATION_DRAFT_KEY = 'device-authorization-request-v1';
const DATABASE_NAME = "joko-ui";
const DATABASE_VERSION = 1;
const PROFILE_STORE = "profiles";
const SECRET_STORE = "secrets";
const KEY_STORE = "keys";
const DRAFT_STORE = "drafts";
const NEW_SESSION_DRAFT_PREFIX = "new-session\u0000";
const RECENT_PROJECTS_PREFIX = "recent-projects\u0000";
const PENDING_EXTENSION_USE_PREFIX = "pending-extension-use\u0000";
const PENDING_EXTENSION_SUGGESTION_PREFIX = "pending-extension-suggestion\u0000";
const RECENT_EXTENSION_SUGGESTIONS_PREFIX = "recent-extension-suggestions\u0000";
const PREFERENCE_STORE = "preferences";
const setupAppearanceOwner = "setup-appearance-owner";
const setupAppearanceDefaults = "setup-appearance-explicit-defaults";
const setupRendererDefaults = "setup-renderer-explicit-defaults";
const MACHINE_CACHE_STORE = "machine-caches";
const CURRENT_OBJECT_STORES = [
  PROFILE_STORE,
  SECRET_STORE,
  KEY_STORE,
  DRAFT_STORE,
  PREFERENCE_STORE,
  MACHINE_CACHE_STORE
] as const;
const MAXIMUM_BROWSER_COMMENT_MARKER_NUMBER = 0xffff_ffff;

let databaseOpenInFlight: Promise<IDBDatabase> | undefined;

interface PersistedRenderedAnnotation {
  readonly name: string;
  readonly mediaType: "image/png" | "image/jpeg";
  readonly data: Uint8Array;
  readonly strokes: readonly ImageAnnotationStroke[];
}

interface PersistedAttachment {
  readonly id: string;
  readonly kind: AttachmentDraft["kind"];
  readonly name: string;
  readonly mediaType: string;
  readonly lastModified: number;
  readonly bytes: Blob;
  readonly annotationStrokes?: readonly ImageAnnotationStroke[];
  readonly renderedAnnotation?: PersistedRenderedAnnotation;
}

interface PersistedBrowserCommentDraftItem extends Omit<BrowserCommentDraftItem, "screenshot"> {
  readonly screenshot: PersistedAttachment;
}

interface PersistedComposerDraft extends Omit<ComposerDraft, "attachments" | "browserComments"> {
  readonly attachments: readonly PersistedAttachment[];
  readonly browserComments: readonly PersistedBrowserCommentDraftItem[];
}

interface PersistedNewSessionLocalDraft extends Omit<NewSessionLocalDraft, "attachments" | "browserComments"> {
  readonly attachments: readonly PersistedAttachment[];
  readonly browserComments: readonly PersistedBrowserCommentDraftItem[];
  readonly pairedOutbox?: PendingPairedNewDraft;
}

interface PersistedPendingExtensionSuggestion extends Omit<PendingExtensionSuggestionView, "draft"> {
  readonly draft: PersistedNewSessionLocalDraft;
}

interface EncryptedSecret {
  readonly profileId: string;
  readonly iv: ArrayBuffer;
  readonly ciphertext: ArrayBuffer;
}

export interface UiPreferences extends AppearancePreferences {
  readonly locale: LocalePreference;
  readonly theme: Theme;
  readonly inspectorOpen: boolean;
  readonly navigationOpen: boolean;
  readonly navigationMode: NavigationMode;
  readonly navigationWidth: number;
  readonly composerSendShortcut: ComposerSendShortcutPreference;
  readonly composerFollowUpBehavior: ComposerFollowUpBehavior;
  readonly messageSearchSort: MessageSearchSortPreference;
  /** Local product preference for displaying the message navigation rail. */
  readonly messageNavRailEnabled: boolean;
  readonly showIgnoredDirectories: boolean;
  readonly worktreeModelNaming: boolean;
  readonly homeUsageDashboardByOwner: Readonly<Record<string, boolean>>;
  /** Owner-scoped custom instructions snapshotted into newly-created tasks. */
  readonly personalizationPrompts: PersonalizationPrompts;
  /** Destination for public and private-network HTTP(S) message links. */
  readonly webLinkOpenPreference: LinkOpenPreference;
  /** Destination for loopback HTTP(S) message links. */
  readonly localLinkOpenPreference: LinkOpenPreference;
  /** Enables a word-level opacity reveal while assistant text streams. */
  readonly streamFadeEnabled: boolean;
  readonly showPartnerReplyQuotes?: boolean;
  /** Enables local OS notifications for new durable task-attention edges. */
  readonly sessionNotificationsEnabled: boolean;
  /** Default for fresh project tasks; eligibility still fails closed per Target. */
  readonly newSessionWorktreeEnabled: boolean;
  readonly newSessionWorktreeOnDemand: boolean;
  readonly worktreeOnDemandByProject: Readonly<Record<string, boolean>>;
  /** Per-project worktree isolation overrides (max 200 normalized project keys); falls back to newSessionWorktreeEnabled when absent. */
  readonly worktreeEnabledByProject: Readonly<Record<string, boolean>>;
  /** Local to a paired node and repository. null selects the whole checkout. */
  readonly worktreeProfilesByProject: Readonly<Record<string, WorktreeSparseProfileSelection | null>>;
  /** Per-target 7-day snooze timestamps (Unix ms) for the urgent worktree clutter indicator. */
  readonly worktreeClutterSnoozedUntilByTarget: Readonly<Record<string, number>>;
  /** The display strategy is local/global; only ordered identities are owner-scoped. */
  readonly sidebarDisplayPreferences: SidebarDisplayPreferences;
  /** Manual project/pinned order and collapsed projects are isolated per Orchestrator owner. */
  readonly sidebarOwnerLayouts: SidebarOwnerLayouts;
  /** Application shortcut overrides; null disables an action. */
  readonly appShortcutOverrides: AppShortcutOverrides;
  /** Explicit opt-in for connecting a remembered Orchestrator as soon as this client opens. */
  readonly automaticConnectionTarget?: AutomaticConnectionTarget;
  /** Local multi-node task filter. `all` is the product default. */
  readonly machineSelection: MachineSelection;
}

export type AutomaticConnectionTarget =
  | { readonly kind: "managedLocal" }
  | { readonly kind: "profile"; readonly profileId: string };

export type ComposerSendShortcutPreference = "enter" | "smart" | "modifier-enter";
export type ComposerFollowUpBehavior = "queue" | "steer";
export type MessageSearchSortPreference = "relevance" | "activityDesc" | "activityAsc";
export type LinkOpenPreference = "sidebar" | "external";
export type LinkOpenKind = "web" | "local";
export const LINK_OPEN_DEFAULTS: Readonly<Record<LinkOpenKind, LinkOpenPreference>> = {
  web: "external",
  local: "sidebar"
};
export type PersonalizationPrompts = Readonly<Record<string, string>>;
export type UiPreferencesMutation = (current: UiPreferences) => UiPreferences;

export const PERSONALIZATION_PROMPT_MAX_LENGTH = 8_000;
export const PERSONALIZATION_PROMPT_MAX_OWNERS = 32;
export const WORKTREE_ENABLED_BY_PROJECT_MAX_KEYS = 200;
export const WORKTREE_CLUTTER_SNOOZE_MAX_KEYS = 200;
export const WORKTREE_CLUTTER_SNOOZE_MS = 7 * 24 * 60 * 60 * 1_000;

export const DEFAULT_UI_PREFERENCES: UiPreferences = {
  ...DEFAULT_APPEARANCE_PREFERENCES,
  locale: "system",
  theme: "dark",
  inspectorOpen: true,
  navigationOpen: true,
  navigationMode: "expanded",
  navigationWidth: NAVIGATION_DEFAULT_WIDTH,
  composerSendShortcut: "enter",
  composerFollowUpBehavior: "queue",
  messageSearchSort: "relevance",
  messageNavRailEnabled: true,
  showIgnoredDirectories: false,
  worktreeModelNaming: false,
  homeUsageDashboardByOwner: {},
  personalizationPrompts: {},
  webLinkOpenPreference: LINK_OPEN_DEFAULTS.web,
  localLinkOpenPreference: LINK_OPEN_DEFAULTS.local,
  streamFadeEnabled: true,
  showPartnerReplyQuotes: true,
  sessionNotificationsEnabled: true,
  newSessionWorktreeEnabled: false,
  newSessionWorktreeOnDemand: false,
  worktreeOnDemandByProject: {},
  worktreeEnabledByProject: {},
  worktreeProfilesByProject: {},
  worktreeClutterSnoozedUntilByTarget: {},
  sidebarDisplayPreferences: DEFAULT_SIDEBAR_DISPLAY_PREFERENCES,
  sidebarOwnerLayouts: {},
  appShortcutOverrides: {},
  machineSelection: "all"
};

const UI_PREFERENCE_KEYS = [
  "appShortcutOverrides",
  "chatLayout",
  "chatWidthPercent",
  "codeFamily",
  "codeSize",
  "composerSendShortcut",
  "composerFollowUpBehavior",
  "inspectorOpen",
  "webLinkOpenPreference",
  "localLinkOpenPreference",
  "locale",
  "machineSelection",
  "messageNavRailEnabled",
  "showIgnoredDirectories",
  "worktreeModelNaming",
  "homeUsageDashboardByOwner",
  "messageSearchSort",
  "navigationMode",
  "navigationOpen",
  "navigationWidth",
  "newSessionWorktreeEnabled",
  "newSessionWorktreeOnDemand",
  "worktreeOnDemandByProject",
  "worktreeEnabledByProject",
  "worktreeProfilesByProject",
  "worktreeClutterSnoozedUntilByTarget",
  "personalizationPrompts",
  "sessionNotificationsEnabled",
  "sidebarDisplayPreferences",
  "sidebarOwnerLayouts",
  "streamFadeEnabled",
  "showPartnerReplyQuotes",
  "terminalFamily",
  "terminalSize",
  "theme",
  "typography",
  "uiFamily",
  "uiSize",
  "windowZoom"
] as const;

/** Treat IndexedDB data as untrusted and accept only current keys and values. */
export function normalizeUiPreferences(value: unknown): UiPreferences {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return DEFAULT_UI_PREFERENCES;
  const persisted = value as Record<string, unknown>;
  const allowed = new Set<string>([...UI_PREFERENCE_KEYS, "automaticConnectionTarget"]);
  if (Object.keys(persisted).some((key) => !allowed.has(key))) return DEFAULT_UI_PREFERENCES;

  // The durable representation intentionally contains only non-default
  // overrides. Rehydrate omitted fields before validating the exact current
  // schema so one restored default never discards unrelated saved choices.
  const record: Record<string, unknown> = { ...DEFAULT_UI_PREFERENCES, ...persisted };
  const savedSidebarDisplay = record["sidebarDisplayPreferences"];
  // Existing v1 records predate the separate Inbox view and device strip.
  if (savedSidebarDisplay !== null && typeof savedSidebarDisplay === "object" && !Array.isArray(savedSidebarDisplay)) {
    record["sidebarDisplayPreferences"] = {
      listMode: DEFAULT_SIDEBAR_DISPLAY_PREFERENCES.listMode,
      showDeviceStrip: DEFAULT_SIDEBAR_DISPLAY_PREFERENCES.showDeviceStrip,
      ...savedSidebarDisplay
    };
  }

  const appearance = normalizeAppearancePreferences(record);
  const personalizationPrompts = normalizePersonalizationPrompts(record["personalizationPrompts"]);
  const homeUsageDashboardByOwner = record["homeUsageDashboardByOwner"];
  const worktreeEnabledByProject = normalizeWorktreeEnabledByProject(record["worktreeEnabledByProject"]);
  const worktreeOnDemandByProject = normalizeWorktreeEnabledByProject(record["worktreeOnDemandByProject"]);
  const worktreeProfilesByProject = normalizeWorktreeProfiles(record["worktreeProfilesByProject"]);
  const worktreeClutterSnoozedUntilByTarget = normalizeWorktreeClutterSnoozedUntilByTarget(record["worktreeClutterSnoozedUntilByTarget"]);
  const sidebarDisplayPreferences = normalizeSidebarDisplayPreferences(record["sidebarDisplayPreferences"]);
  const sidebarOwnerLayouts = normalizeSidebarOwnerLayouts(record["sidebarOwnerLayouts"]);
  const appShortcutOverrides = normalizeAppShortcutOverrides(record["appShortcutOverrides"]);
  const machineSelection = normalizeMachineSelection(record["machineSelection"]);
  const automaticConnectionTarget = Object.hasOwn(persisted, "automaticConnectionTarget")
    ? normalizeAutomaticConnectionTarget(persisted["automaticConnectionTarget"])
    : undefined;
  if (
    !samePersistedValue(appearance, {
      typography: record["typography"],
      chatLayout: record["chatLayout"],
      chatWidthPercent: record["chatWidthPercent"],
      uiFamily: record["uiFamily"],
      codeFamily: record["codeFamily"],
      terminalFamily: record["terminalFamily"],
      uiSize: record["uiSize"],
      codeSize: record["codeSize"],
      terminalSize: record["terminalSize"],
      windowZoom: record["windowZoom"]
    })
    || (record["locale"] !== "system" && record["locale"] !== "en" && record["locale"] !== "zh-CN" && record["locale"] !== "en-XA")
    || (record["theme"] !== "dark" && record["theme"] !== "light" && record["theme"] !== "system")
    || typeof record["inspectorOpen"] !== "boolean"
    || !isNavigationMode(record["navigationMode"])
    || typeof record["navigationOpen"] !== "boolean"
    || record["navigationOpen"] !== (record["navigationMode"] !== "hidden")
    || normalizeNavigationWidth(record["navigationWidth"]) !== record["navigationWidth"]
    || (record["composerSendShortcut"] !== "enter" && record["composerSendShortcut"] !== "smart" && record["composerSendShortcut"] !== "modifier-enter")
    || (record["composerFollowUpBehavior"] !== "queue" && record["composerFollowUpBehavior"] !== "steer")
    || (record["messageSearchSort"] !== "relevance" && record["messageSearchSort"] !== "activityDesc" && record["messageSearchSort"] !== "activityAsc")
    || typeof record["messageNavRailEnabled"] !== "boolean"
    || typeof record["showIgnoredDirectories"] !== "boolean"
    || typeof record["worktreeModelNaming"] !== "boolean"
    || !validDashboardOverrides(homeUsageDashboardByOwner)
    || !samePersistedValue(personalizationPrompts, record["personalizationPrompts"])
    || (record["webLinkOpenPreference"] !== "sidebar" && record["webLinkOpenPreference"] !== "external")
    || (record["localLinkOpenPreference"] !== "sidebar" && record["localLinkOpenPreference"] !== "external")
    || typeof record["streamFadeEnabled"] !== "boolean"
    || typeof record['showPartnerReplyQuotes'] !== 'boolean'
    || typeof record["sessionNotificationsEnabled"] !== "boolean"
    || typeof record["newSessionWorktreeEnabled"] !== "boolean"
    || typeof record["newSessionWorktreeOnDemand"] !== "boolean"
    || record["newSessionWorktreeOnDemand"] && !record["newSessionWorktreeEnabled"]
    || !samePersistedValue(worktreeOnDemandByProject, record["worktreeOnDemandByProject"])
    || Object.keys(worktreeOnDemandByProject).some(key => !worktreeOnDemandByProject[key] || worktreeEnabledByProject[key] !== true)
    || !samePersistedValue(worktreeEnabledByProject, record["worktreeEnabledByProject"])
    || !samePersistedValue(worktreeProfilesByProject, record["worktreeProfilesByProject"])
    || !samePersistedValue(worktreeClutterSnoozedUntilByTarget, record["worktreeClutterSnoozedUntilByTarget"])
    || !samePersistedValue(sidebarDisplayPreferences, record["sidebarDisplayPreferences"])
    || !samePersistedValue(sidebarOwnerLayouts, record["sidebarOwnerLayouts"])
    || !samePersistedValue(appShortcutOverrides, record["appShortcutOverrides"])
    || !samePersistedValue(machineSelection, record["machineSelection"])
    || (Object.hasOwn(persisted, "automaticConnectionTarget") && automaticConnectionTarget === undefined)
  ) return DEFAULT_UI_PREFERENCES;

  return {
    ...appearance,
    locale: record["locale"],
    theme: record["theme"],
    inspectorOpen: record["inspectorOpen"],
    navigationOpen: record["navigationOpen"],
    navigationMode: record["navigationMode"],
    navigationWidth: record["navigationWidth"] as number,
    composerSendShortcut: record["composerSendShortcut"],
    composerFollowUpBehavior: record["composerFollowUpBehavior"],
    messageSearchSort: record["messageSearchSort"],
    messageNavRailEnabled: record["messageNavRailEnabled"],
    showIgnoredDirectories: record["showIgnoredDirectories"],
    worktreeModelNaming: record["worktreeModelNaming"],
    homeUsageDashboardByOwner,
    personalizationPrompts,
    webLinkOpenPreference: record["webLinkOpenPreference"],
    localLinkOpenPreference: record["localLinkOpenPreference"],
    streamFadeEnabled: record["streamFadeEnabled"],
    showPartnerReplyQuotes: record['showPartnerReplyQuotes'],
    sessionNotificationsEnabled: record["sessionNotificationsEnabled"],
    newSessionWorktreeEnabled: record["newSessionWorktreeEnabled"],
    newSessionWorktreeOnDemand: record["newSessionWorktreeOnDemand"],
    worktreeOnDemandByProject,
    worktreeEnabledByProject,
    worktreeProfilesByProject,
    worktreeClutterSnoozedUntilByTarget,
    sidebarDisplayPreferences,
    sidebarOwnerLayouts,
    appShortcutOverrides,
    machineSelection,
    ...(automaticConnectionTarget === undefined ? {} : { automaticConnectionTarget })
  };
}

function normalizeAutomaticConnectionTarget(value: unknown): AutomaticConnectionTarget | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record["kind"] === "managedLocal" && exactKeys(record, ["kind"])) return { kind: "managedLocal" };
  if (
    record["kind"] === "profile"
    && exactKeys(record, ["kind", "profileId"])
    && typeof record["profileId"] === "string"
    && record["profileId"].length > 0
    && record["profileId"].length <= 256
    && !/[\u0000-\u001f\u007f]/u.test(record["profileId"])
  ) return { kind: "profile", profileId: record["profileId"] };
  return undefined;
}

function exactKeys(record: Readonly<Record<string, unknown>>, keys: readonly string[]): boolean {
  return Object.keys(record).length === keys.length && keys.every((key) => Object.hasOwn(record, key));
}

function samePersistedValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left)
      && Array.isArray(right)
      && left.length === right.length
      && left.every((item, index) => samePersistedValue(item, right[index]));
  }
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") return false;
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const keys = Object.keys(leftRecord);
  return keys.length === Object.keys(rightRecord).length
    && keys.every((key) => Object.hasOwn(rightRecord, key) && samePersistedValue(leftRecord[key], rightRecord[key]));
}

function normalizeConnectionProfile(value: unknown): ConnectionProfile | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const required = ["deviceId", "id", "name", "origin", "serverId"];
  const allowed = new Set([...required, "lastConnectedAt", "managedLocal", "endpointPublicKey", "transportKind", "entryId"]);
  if (required.some((key) => !Object.hasOwn(record, key)) || Object.keys(record).some((key) => !allowed.has(key))) {
    return undefined;
  }
  if (
    !validConnectionIdentity(record["id"], 128)
    || !validConnectionIdentity(record["deviceId"], 256)
    || !validConnectionIdentity(record["serverId"], 256)
    || record['entryId'] !== undefined && (typeof record['entryId'] !== 'string' || !/^[a-z0-9][a-z0-9._:-]{0,127}$/iu.test(record['entryId']))
    || (record["endpointPublicKey"] !== undefined && (typeof record["endpointPublicKey"] !== "string" || !/^ed25519:[a-f0-9]{64}$/u.test(record["endpointPublicKey"])))
    || (record["transportKind"] !== undefined && !['https', 'iroh', 'tailcat', 'webrtc', 'http-connect'].includes(String(record["transportKind"])))
    || (record["transportKind"] !== undefined && record["transportKind"] !== 'https' && record["endpointPublicKey"] === undefined)
    || typeof record["name"] !== "string"
    || record["name"].length === 0
    || record["name"].length > 256
    || record["name"].trim() !== record["name"]
    || (Object.hasOwn(record, "managedLocal") && typeof record["managedLocal"] !== "boolean")
    || (Object.hasOwn(record, "lastConnectedAt") && (
      typeof record["lastConnectedAt"] !== "number"
      || !Number.isSafeInteger(record["lastConnectedAt"])
      || record["lastConnectedAt"] < 0
    ))
  ) return undefined;
  if (typeof record["origin"] !== "string") return undefined;
  let origin: URL;
  try {
    origin = new URL(record["origin"]);
  } catch {
    return undefined;
  }
  if (
    (origin.protocol !== "http:" && origin.protocol !== "https:")
    || origin.username !== ""
    || origin.password !== ""
    || origin.search !== ""
    || origin.hash !== ""
    || origin.origin !== record["origin"]
  ) return undefined;
  return {
    id: record["id"],
    deviceId: record["deviceId"],
    serverId: record["serverId"],
    name: record["name"],
    origin: record["origin"],
    ...(record['entryId'] === undefined ? {} : { entryId: record['entryId'] as string }),
    ...(record["endpointPublicKey"] === undefined ? {} : { endpointPublicKey: record["endpointPublicKey"] as string }),
    ...(record["transportKind"] === undefined ? {} : { transportKind: record["transportKind"] as ConnectionProfile['transportKind'] }),
    ...(Object.hasOwn(record, "managedLocal") ? { managedLocal: record["managedLocal"] as boolean } : {}),
    ...(Object.hasOwn(record, "lastConnectedAt") ? { lastConnectedAt: record["lastConnectedAt"] as number } : {})
  };
}

function validConnectionIdentity(value: unknown, maximumLength: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maximumLength &&
    value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value);
}

function endpointTransportOwner(profile: ConnectionProfile): string {
  return JSON.stringify([profile.id, profile.origin, profile.serverId, profile.endpointPublicKey, profile.transportKind]);
}
function credentialOwner(profile: ConnectionProfile): string {
  return JSON.stringify(['device-credential-v1', profile.id, profile.deviceId, profile.serverId, profile.endpointPublicKey ?? profile.origin]);
}
function entriesOwner(profile: ConnectionProfile) {
  if (!profile.endpointPublicKey) throw new Error('Multiple entrances require the saved full node public key.');
  return { profileId: profile.id, deviceId: profile.deviceId, serverId: profile.serverId, endpointPublicKey: profile.endpointPublicKey };
}

async function endpointTransportCredentialId(profileId: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(profileId)));
  return `transport_${Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')}`;
}
async function connectionEntriesCredentialId(profileId: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(profileId)));
  return `entries_${Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')}`;
}

function persistedUiPreferences(value: UiPreferences): { -readonly [Key in keyof UiPreferences]?: UiPreferences[Key] } {
  // Store only non-default overrides so untouched controls continue
  // to follow future product defaults.
  const persisted: { -readonly [Key in keyof UiPreferences]?: UiPreferences[Key] } = { ...value };
  if (value.locale === DEFAULT_UI_PREFERENCES.locale) delete persisted.locale;
  if (value.composerSendShortcut === DEFAULT_UI_PREFERENCES.composerSendShortcut) delete persisted.composerSendShortcut;
  if (value.composerFollowUpBehavior === DEFAULT_UI_PREFERENCES.composerFollowUpBehavior) delete persisted.composerFollowUpBehavior;
  if (value.messageNavRailEnabled) delete persisted.messageNavRailEnabled;
  if (!value.worktreeModelNaming) delete persisted.worktreeModelNaming;
  if (!value.showIgnoredDirectories) delete persisted.showIgnoredDirectories;
  if (!Object.keys(value.homeUsageDashboardByOwner).length) delete persisted.homeUsageDashboardByOwner;
  if (value.webLinkOpenPreference === LINK_OPEN_DEFAULTS.web) delete persisted.webLinkOpenPreference;
  if (value.localLinkOpenPreference === LINK_OPEN_DEFAULTS.local) delete persisted.localLinkOpenPreference;
  if (value.streamFadeEnabled) delete persisted.streamFadeEnabled;
  if (value.showPartnerReplyQuotes !== false) delete persisted.showPartnerReplyQuotes;
  if (value.sessionNotificationsEnabled) delete persisted.sessionNotificationsEnabled;
  if (!value.newSessionWorktreeEnabled) delete persisted.newSessionWorktreeEnabled;
  if (!value.newSessionWorktreeOnDemand) delete persisted.newSessionWorktreeOnDemand;
  if (Object.keys(value.worktreeOnDemandByProject).length === 0) delete persisted.worktreeOnDemandByProject;
  if (Object.keys(value.worktreeEnabledByProject).length === 0) delete persisted.worktreeEnabledByProject;
  if (Object.keys(value.worktreeProfilesByProject).length === 0) delete persisted.worktreeProfilesByProject;
  if (Object.keys(value.worktreeClutterSnoozedUntilByTarget).length === 0) delete persisted.worktreeClutterSnoozedUntilByTarget;
  if (Object.keys(value.personalizationPrompts).length === 0) delete persisted.personalizationPrompts;
  if (value.automaticConnectionTarget === undefined) delete persisted.automaticConnectionTarget;
  if (value.machineSelection === "all") delete persisted.machineSelection;
  return persisted;
}

function appearanceDefaults(value: unknown): Set<DesktopAppearanceField> {
  if (value === undefined) return new Set();
  if (!Array.isArray(value) || value.length > desktopAppearanceFields.length || value.some(key => !desktopAppearanceFields.includes(key))
    || new Set(value).size !== value.length) throw new Error("The stored appearance choices cannot be read safely.");
  return new Set(value);
}

function readableSetupPreferences(stored: unknown): UiPreferences {
  const current = normalizeUiPreferences(stored);
  // The ordinary UI falls back to defaults for an unreadable or newer record.
  // A remote merge must preserve that record until its owner can read it.
  if (stored !== undefined && current === DEFAULT_UI_PREFERENCES) throw new Error("The current appearance preferences cannot be read safely.");
  return current;
}

function rendererDefaults(raw: unknown): Set<RendererPreferenceField> {
  if (raw === undefined) return new Set();
  if (!Array.isArray(raw) || raw.length > rendererPreferenceFields.length || new Set(raw).size !== raw.length
    || raw.some(key => !rendererPreferenceFields.includes(key))) throw new Error("Unreadable application preference choices.");
  return new Set(raw);
}

function publishCommittedPreferences(current: UiPreferences, next: UiPreferences) {
  if (!sameAppearanceProjection(current, next)) publishAppearancePreferencesChange();
  if (!sameAppShortcutProjection(current, next)) publishAppShortcutPreferencesChange();
  if (!sameSessionNotificationPreference(current, next)) publishSessionNotificationPreferenceChange();
  if (!sameLocalePreference(current, next)) publishLocalePreferenceChange();
  if (!sameConversationPreferences(current, next)) publishConversationPreferencesChange();
}

const rendererRevisionKey = (section: RendererSection) => "helper-settings-revision:" + section;
interface RendererReview {
  section: RendererSection;
  expected: RendererSnapshot;
  ownerId?: string | undefined;
  check(): void;
}

function rendererSelection(section: RendererSection, prefs: UiPreferences, ownerId: string | undefined) {
  return rendererValue(section, section === "appearance"
    ? Object.fromEntries(desktopAppearanceFields.map(key => [key, prefs[key]]))
    : { theme: prefs.theme, language: prefs.locale, notifications: prefs.sessionNotificationsEnabled,
      sendShortcut: prefs.composerSendShortcut, followUpBehavior: prefs.composerFollowUpBehavior,
      webLinks: prefs.webLinkOpenPreference, localLinks: prefs.localLinkOpenPreference,
      streamFade: prefs.streamFadeEnabled ? "on" : "off", messageNavigation: prefs.messageNavRailEnabled,
      worktreeModelNaming: prefs.worktreeModelNaming, showIgnoredDirectories: prefs.showIgnoredDirectories,
      ...(validDashboardOwner(ownerId)
        && { homeUsageDashboard: homeUsageDashboardEnabled(prefs.homeUsageDashboardByOwner, ownerId) }) });
}

function rendererSnapshot(section: RendererSection, current: UiPreferences, storedRevision: unknown, ownerId?: string): RendererSnapshot {
  if (storedRevision !== undefined && !isDesktopAppearanceStoreId(storedRevision)) throw new Error("Unreadable settings revision.");
  return { revision: storedRevision ?? "initial", value: rendererSelection(section, current, ownerId),
    defaults: rendererSelection(section, DEFAULT_UI_PREFERENCES, ownerId) };
}

function canonicalUiPreferencesCandidate(value: UiPreferences): UiPreferences {
  if (value.automaticConnectionTarget !== undefined || !Object.hasOwn(value, "automaticConnectionTarget")) return value;
  const { automaticConnectionTarget: _automaticConnectionTarget, ...current } = value;
  return current;
}

export interface ComposerDraftSnapshot {
  readonly revision: number;
  readonly draft?: ComposerDraft;
}

function protectsTaskDraft(draft: PersistedComposerDraft | undefined): boolean {
  return !!draft && (!!draft.text || !!draft.attachments?.length || !!draft.browserComments?.length
    || !!draft.mentions?.length || !!draft.replyQuote || !!draft.todoQuote || !!draft.builtinSkillIntent
    || !!draft.extraDirectoryIds?.length || !!draft.editorDocument && !composerDocumentIsEmpty(draft.editorDocument));
}

interface ComposerDraftRecord {
  readonly revision: number;
  readonly draft: PersistedComposerDraft;
}

interface PersistedMessageEdit extends Omit<PendingMessageEdit, "draft"> {
  readonly draft: PersistedComposerDraft;
}

function currentPendingMessageEdit(value: unknown): PersistedMessageEdit | undefined {
  if (value === undefined) return undefined;
  const item = value as Partial<PersistedMessageEdit> | null;
  if (item === null || typeof item !== "object"
    || ![item.operationId, item.sourceMessageId, item.sourceEventId].every(id => validConnectionIdentity(id, 512))
    || typeof item.expectedGeneration !== "bigint" || item.expectedGeneration < 1n || item.expectedGeneration > BigInt(Number.MAX_SAFE_INTEGER)
    || (item.target?.kind !== "session_start" && item.target?.kind !== "history"
      && (item.target?.kind !== "native_entry" || !validConnectionIdentity(item.target.entryId, 512)))
    || item.draft?.deliveryMode !== "prompt" || typeof item.draft.text !== "string" || !Array.isArray(item.draft.attachments)) {
    throw new Error("The saved edited message is invalid.");
  }
  return item as PersistedMessageEdit;
}

function currentDraftRecord(value: unknown): ComposerDraftRecord | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || !("revision" in value) || !("draft" in value)
    || !Number.isSafeInteger(value.revision) || (value.revision as number) < 1
    || value.draft === null || typeof value.draft !== "object") throw new Error("The task draft record is invalid.");
  return value as ComposerDraftRecord;
}

export type SessionDraftSurface = "application" | "partner-window" | `task-window:${number}` | `task-window:${number}:navigation:${string}`;

export function normalizePendingSideChatDraft(value: unknown): PendingSideChatDraft | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some(key => !["operationId", "sourceSessionId", "sourceGeneration", "backendId", "targetId", "quote"].includes(key))
    || ![record["operationId"], record["sourceSessionId"], record["backendId"], record["targetId"]].every(value => validConnectionIdentity(value, 512))
    || typeof record["sourceGeneration"] !== "string" || !/^[1-9][0-9]{0,15}$/u.test(record["sourceGeneration"])
    || BigInt(record["sourceGeneration"]) > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
  const quote = record["quote"] === undefined ? undefined : normalizeSelectionQuoteDrafts([record["quote"]])[0];
  if (record["quote"] !== undefined && (!quote || quote.sessionId !== record["sourceSessionId"])) return undefined;
  return { operationId: record["operationId"] as string, sourceSessionId: record["sourceSessionId"] as string,
    backendId: record["backendId"] as string, targetId: record["targetId"] as string, sourceGeneration: record["sourceGeneration"],
    ...(quote === undefined ? {} : { quote }) };
}

function pendingSideChatKey(serverId: string, profileId: string, sessionId: string, surface: SessionDraftSurface): string {
  sessionDraftKey(serverId, profileId, sessionId, surface);
  return JSON.stringify(["side-chat-v1", serverId, profileId, sessionId, surface]);
}

function messageForkKey(serverId: string, profileId: string, sessionId: string, eventId: string, surface: SessionDraftSurface): string {
  sessionDraftKey(serverId, profileId, sessionId, surface);
  if (!validConnectionIdentity(eventId, 512)) throw new Error("A message fork requires its original Event ID.");
  return JSON.stringify(["message-fork-v1", serverId, profileId, sessionId, eventId, surface]);
}

function readMessageFork(value: unknown, sessionId: string, eventId: string): PendingMessageFork | undefined {
  if (value === undefined) return undefined;
  const record = value as PendingMessageFork | null;
  if (!record || typeof record !== "object" || Array.isArray(record) || record.sourceSessionId !== sessionId || record.eventId !== eventId
    || ![record.operationId, record.backendId, record.targetId, record.messageId, record.displayName].every(id => validConnectionIdentity(id, 512))
    || (record.historyTarget === undefined ? !validConnectionIdentity(record.nativeEntryId, 4_096)
      : record.nativeEntryId !== "" || !record.historyTarget
        || ![record.historyTarget.backendId, record.historyTarget.providerId, record.historyTarget.modelId].every(id => validConnectionIdentity(id, 512))
        || record.historyTarget.effort !== undefined && !validConnectionIdentity(record.historyTarget.effort, 256)
        || !(typeof record.historyTarget.fastMode === "boolean" || record.historyTarget.fastMode === "ultrafast"))
    || typeof record.sourceGeneration !== "string" || !/^[1-9][0-9]{0,15}$/u.test(record.sourceGeneration)
    || BigInt(record.sourceGeneration) > BigInt(Number.MAX_SAFE_INTEGER)
    || record.draft !== undefined && (typeof record.draft?.text !== "string"
      || composerDocumentPlainText(normalizeComposerDocument(record.draft.editorDocument, record.draft.text)) !== record.draft.text)) {
    throw new Error("The saved message fork identity or draft is invalid.");
  }
  return record;
}

function sessionDraftKey(serverId: string, profileId: string, sessionId: string, surface: SessionDraftSurface): string {
  if (!validSessionDraftSurface(surface)) throw new Error("A task draft requires a valid server, profile and session identity.");
  return JSON.stringify([...sessionDraftOwner(serverId, profileId, sessionId), surface]);
}

function sessionDraftOwner(serverId: string, profileId: string, sessionId: string): readonly [string, string, string] {
  if (!validConnectionIdentity(serverId, 512) || !validConnectionIdentity(profileId, 512) || !validConnectionIdentity(sessionId, 512)) {
    throw new Error("A task draft requires a valid server, profile and session identity.");
  }
  return [serverId, profileId, sessionId];
}

function readDraftRetirement(store: IDBObjectStore, serverId: string, profileId: string, sessionId: string): Promise<unknown> {
  const owner = JSON.stringify(sessionDraftOwner(serverId, profileId, sessionId));
  return requestResult(store.get(`deleted-task-draft-v1:${owner}`));
}

function discardSessionDraftRows(store: IDBObjectStore, serverId: string, profileId: string, ids: readonly string[], profile?: ConnectionProfile): void {
  const owners = new Set(ids.map(id => JSON.stringify(sessionDraftOwner(serverId, profileId, id))));
  for (const owner of owners) {
    const prefix = `${owner.slice(0, -1)},`;
    const starts = [prefix, `message-edit-v1:${prefix}`, `paired-outbox:${prefix}`, `history-rewind-v1:${prefix}`];
    if (profile) starts.push(taskInputProfilePrefix(profile) + prefix);
    for (const start of starts) store.delete(IDBKeyRange.bound(start, `${start}\uffff`));
    store.put(true, `deleted-task-draft-v1:${owner}`);
  }
}

/** One outstanding rewind per task across windows, pinned to the original pairing. */
function historyRewindKey(profile: ConnectionProfile, sessionId: string, backendId: string, targetId: string): string {
  if (!validConnectionIdentity(profile.deviceId, 512) || !validConnectionIdentity(profile.origin, 4096)
    || !validConnectionIdentity(backendId, 512) || !validConnectionIdentity(targetId, 512)) throw new Error("Missing rewind connection.");
  const pin = sha256HexSync(new TextEncoder().encode(extensionSettingsProfileKey(profile)));
  return "history-rewind-v1:" + JSON.stringify([...sessionDraftOwner(profile.serverId, profile.id, sessionId), pin, backendId, targetId]);
}

function savedHistoryRewind(value: unknown, sessionId: string): PendingHistoryRewind {
  const row = value as Partial<PendingHistoryRewind> | null;
  const files = row?.historyFileRestore;
  const generation = (v: unknown): v is string => typeof v === "string" && /^[1-9][0-9]{0,15}$/u.test(v) && BigInt(v) <= BigInt(Number.MAX_SAFE_INTEGER);
  if (!row || typeof row !== "object" || Object.keys(row).length !== (files === undefined ? 8 : 9) || row.sessionId !== sessionId
    || files !== undefined && (!files || typeof files !== "object" || Object.keys(files).length !== 3
      || !validConnectionIdentity(files.workspaceId, 1024) || !validConnectionIdentity(files.changeSetId, 1024)
      || !validConnectionIdentity(files.previewId, 1024))
    || !validConnectionIdentity(row.backendId, 512) || !validConnectionIdentity(row.targetId, 512)
    || !validConnectionIdentity(row.sessionId, 512) || !validConnectionIdentity(row.messageId, 1024) || !validConnectionIdentity(row.eventId, 1024)
    || !generation(row.generation) || !generation(row.sourceGeneration) || BigInt(row.sourceGeneration) > BigInt(row.generation)
    || typeof row.operationId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(row.operationId)) {
    throw new Error("Invalid original dialogue rewind receipt.");
  }
  return { operationId: row.operationId, sessionId, backendId: row.backendId, targetId: row.targetId,
    generation: row.generation, sourceGeneration: row.sourceGeneration,
    messageId: row.messageId, eventId: row.eventId, ...(files ? { historyFileRestore: {
      workspaceId: files.workspaceId, changeSetId: files.changeSetId, previewId: files.previewId } } : {}) };
}

function taskDeletionPrefix(profile: ConnectionProfile): string {
  return `task-deletion-v1\u0000${extensionSettingsProfileKey(profile)}\u0000`;
}

function taskInputProfilePrefix(profile: ConnectionProfile): string {
  return `input-admission-v1:${extensionSettingsProfileKey(profile)}\u0000`;
}

function taskCreationProfilePrefix(profile: ConnectionProfile): string {
  return `task-creation-outbox-v1:${extensionSettingsProfileKey(profile)}\u0000`;
}

interface StoredTaskCreation {
  readonly record: QueuedTaskCreation;
  readonly form: PersistedNewSessionLocalDraft;
}

function newTaskFormHasInput(form: NewSessionLocalDraft): boolean {
  return !composerDocumentIsEmpty(form.editorDocument) || form.attachments.length > 0 || !!form.browserComments?.length || !!form.extraDirectoryIds?.length;
}

function isJoinedComposerDraftKey(key: IDBValidKey, guestProfilePrefix: string): boolean {
  if (typeof key !== "string" || !key.includes(',"shared:[')) return false;
  try {
    const owner: unknown = JSON.parse(key);
    if (!Array.isArray(owner) || (owner.length !== 3 && owner.length !== 4)
      || typeof owner[1] !== "string" || !owner[1].startsWith(guestProfilePrefix)) return false;
    const source: unknown = JSON.parse(owner[1].slice("shared:".length));
    return Array.isArray(source) && source.length === 10 && source[4] === owner[0] && source[7] === owner[2];
  } catch { return false; }
}

// Joined composer drafts sort under the remote server. Read bounded batches of keys in the deletion transaction.
function removeJoinedComposerDrafts(store: IDBObjectStore, guestProfilePrefix: string, after?: IDBValidKey): void {
  const range = IDBKeyRange.bound(after ?? "[", "]", after !== undefined, true);
  const limit = 128;
  const batch = store.getAllKeys(range, limit);
  batch.onsuccess = () => {
    const keys = batch.result;
    for (const key of keys) {
      if (isJoinedComposerDraftKey(key, guestProfilePrefix)) store.delete(key);
    }
    if (keys.length === limit) removeJoinedComposerDrafts(store, guestProfilePrefix, keys[limit - 1]!);
  };
}

function removeProfileDrafts(store: IDBObjectStore, profile: ConnectionProfile): void {
  const arrayPrefix = (owner: readonly string[]) => `${JSON.stringify(owner).slice(0, -1)},`;
  const session = arrayPrefix([profile.serverId, profile.id]);
  const joined = arrayPrefix([profile.id, profile.serverId]);
  const settings = `{"id":${JSON.stringify(profile.id)},"deviceId":`;
  for (const prefix of [
    session, `message-edit-v1:${session}`, `deleted-task-draft-v1:${session}`, `paired-outbox:${session}`,
    arrayPrefix(["side-chat-v1", profile.serverId, profile.id]), arrayPrefix(["message-fork-v1", profile.serverId, profile.id]),
    `task-sharing-actions\u0000${JSON.stringify([profile.serverId, profile.id])}\u0000`,
    `task-sharing-actions\u0000${arrayPrefix(["guest-leave", profile.serverId, profile.id])}`,
    `task-sharing-operations\u0000${joined}`,
    `iroh-relay-request\u0000${arrayPrefix([profile.id])}`, `input-admission-v1:${settings}`, `task-creation-outbox-v1:${settings}`,
    ...["task-deletion-v1", "setup-settings-group", "setup-skill", "setup-extension", "setup-git", "setup-mcp",
      "setup-provider", "extension-settings-operation", "memory-tidy", "setup-first-preview", "task-team"].map(key => `${key}\u0000${settings}`)
  ]) store.delete(IDBKeyRange.bound(prefix, `${prefix}\uffff`));
  const scope = `${profile.serverId}\u0000${profile.id}`;
  for (const key of [newSessionDraftKey, recentProjectsKey, pendingExtensionUseKey, pendingExtensionSuggestionKey, recentExtensionSuggestionsKey]) {
    const root = key(scope);
    store.delete(root);
    store.delete(IDBKeyRange.bound(`${root}\u0000`, `${root}\u0000\uffff`));
  }
  removeJoinedComposerDrafts(store, `shared:${joined}`);
}

async function removeProfileStorage(id: string, profile?: ConnectionProfile): Promise<void> {
  try {
    const storage = window.localStorage;
    if (!storage) return;
    const offline = offlineInboxProfileKeyPrefix(id);
    const own = profile && JSON.stringify([profile.serverId, profile.id, profile.deviceId]);
    const owned = (key: string) => {
      if (key.startsWith(offline) || key.startsWith(viewedTaskAttentionProfilePrefix(id)) || key.startsWith(scheduleRunViewProfilePrefix(id))
        || key.startsWith(viewedPartnerReplyProfilePrefix(id)) || key.startsWith(viewedPartnerConversationProfilePrefix(id))) return true;
      if (!profile || !own) return false;
      if (key.startsWith(`joko:interaction-owner:v1:terminal:${JSON.stringify([profile.serverId, id]).slice(0, -1)},`)) return true;
      const colon = key.indexOf(":");
      if (colon < 0) return false;
      const kind = key.slice(0, colon), identity = key.slice(colon + 1);
      if (kind === "joko.conversation-entry.v1") return identity.startsWith(`${encodeURIComponent(own)}:`);
      if (["joko.partner.creation.v1", "joko.partner.deletion.v1", "joko.partner.restart.v1"].includes(kind)) {
        return identity.startsWith(encodeURIComponent(`${own.slice(0, -1)},`));
      }
      try {
        const values: unknown = JSON.parse(kind === "joko.partner-routine-creation.v1" ? decodeURIComponent(identity) : identity);
        if (!Array.isArray(values)) return false;
        if (kind === "joko.scheduleHook.operation") return values[0] === id && values[1] === profile.serverId;
        if (kind === "joko.worktree.branch-sync.v1" && typeof values[0] === "string") {
          const owner: unknown = JSON.parse(values[0]);
          return Array.isArray(owner) && owner[0] === id && owner[1] === profile.serverId && owner[2] === profile.deviceId;
        }
        if (kind === "joko.partner-routine-creation.v1" && typeof values[0] === "string") {
          return values[0].startsWith(`${own.slice(0, -1)},`);
        }
        if (!["joko.group-pins.v1", "joko.group-creation.v1", "joko.group-reactions.v1", "joko.conversation-outbox.v1"].includes(kind)) return false;
        const deviceIndex = kind === "joko.group-pins.v1" || kind === "joko.group-creation.v1" ? 3 : 2;
        return values[0] === profile.serverId && values[1] === id && values[deviceIndex] === profile.deviceId;
      } catch { return false; }
    };
    const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index))
      .filter((key): key is string => key !== null && owned(key));
    for (const key of keys) await withLocalReceiptLock(window, key, async () => storage.removeItem(key));
  } catch { /* Optional browser storage can be disabled or cleared independently. */ }
}

function taskInputPrefix(profile: ConnectionProfile, id: string, surface: SessionDraftSurface): string {
  return taskInputProfilePrefix(profile) + sessionDraftKey(profile.serverId, profile.id, id, surface);
}

function storedTaskInput(value: unknown, id: string) {
  if (value === undefined) return;
  const saved = value as { record?: PendingTaskInput; draft?: PersistedComposerDraft; sourceRevision?: number; position?: number;
    pairedNewDraftClear?: PairedNewDraftClear } | null;
  const record = validTaskInput(saved?.record);
  if (record.sessionId !== id || !saved?.draft || typeof saved.draft.text !== "string" || !Array.isArray(saved.draft.attachments)
    || saved.sourceRevision !== undefined && (!Number.isSafeInteger(saved.sourceRevision) || saved.sourceRevision < 0)
    || typeof saved.position !== "number" || !Number.isSafeInteger(saved.position) || saved.position < 1) throw new Error("The original input draft is invalid.");
  return { record, draft: saved.draft, sourceRevision: saved.sourceRevision, position: saved.position, pairedNewDraftClear: saved.pairedNewDraftClear };
}
function validSessionDraftSurface(surface: string): surface is SessionDraftSurface {
  if (surface === "application" || surface === "partner-window") return true;
  const match = /^task-window:(0|[1-9][0-9]*)(?::navigation:(.+))?$/u.exec(surface);
  if (match === null || !Number.isSafeInteger(Number(match[1]))) return false;
  const encoded = match[2];
  if (encoded === undefined) return true;
  if (encoded.length > 6_144) return false;
  try {
    const bootSessionId = decodeURIComponent(encoded);
    return validConnectionIdentity(bootSessionId, 512) && encodeURIComponent(bootSessionId) === encoded;
  } catch {
    return false;
  }
}

export class LocalState {
  readonly #teamChanges = new EventTarget();

  taskTeams(profile: ConnectionProfile): TeamStorage {
    const owner = extensionSettingsProfileKey(profile);
    const access = async (sessionId?: string, action?: "save" | "remove", value?: TeamRecord) => {
      if (value && !validTeamRecord(value)) throw new Error("The team draft is invalid.");
      const key = "task-team\u0000" + owner + "\u0000" + (sessionId ? "lead:" + sessionId : "templates");
      const tx = this.#database.transaction([PROFILE_STORE, DRAFT_STORE], action ? "readwrite" : "readonly");
      const done = transactionDone(tx), drafts = tx.objectStore(DRAFT_STORE);
      const [current, saved] = await Promise.all([
        requestResult<ConnectionProfile | undefined>(tx.objectStore(PROFILE_STORE).get(profile.id)),
        requestResult<unknown>(drafts.get(key))
      ]);
      if (!current || extensionSettingsProfileKey(current) !== owner || saved !== undefined &&
        (!validTeamRecord(saved) || (saved.kind === "run" ? saved.sessionId : undefined) !== sessionId)) {
        await done;
        throw new Error("The original team draft is unavailable.");
      }
      if (value && action) {
        if (value.revision !== (saved?.revision ?? 0) + (action === "save" ? 1 : 0)
          || value.kind === "run" && saved?.kind === "run" && saved.goalOperationId !== value.goalOperationId) {
          await done;
          throw new Error("The team changed in another window. Reload it before continuing.");
        }
        if (action === "save") drafts.put(value, key);
        else drafts.delete(key);
      }
      await done;
      if (action) this.#teamChanges.dispatchEvent(new Event("change"));
      return saved;
    };
    return {
      read: sessionId => access(sessionId),
      save: async value => { await access(value.kind === "run" ? value.sessionId : undefined, "save", value); },
      remove: async value => { await access(value.kind === "run" ? value.sessionId : undefined, "remove", value); },
      observe: listener => {
        this.#teamChanges.addEventListener("change", listener);
        return () => this.#teamChanges.removeEventListener("change", listener);
      }
    };
  }

  readonly pairedDraftChanges = new EventTarget();
  readonly #archiveChanges = new Set<() => void>();
  #archiveChannel?: BroadcastChannel;

  #draftProtectionChanged() {
    for (const refresh of this.#archiveChanges) refresh();
    this.#archiveChannel?.postMessage("refresh");
  }

  taskArchiveDrafts(profile: ConnectionProfile): import("@joko/connection-transport").ArchiveDraftSource {
    return {
      read: () => this.#protectedTaskIds(profile),
      subscribe: changed => {
        this.#archiveChanges.add(changed);
        if (!this.#archiveChannel && typeof BroadcastChannel !== "undefined") {
          try {
            this.#archiveChannel = new BroadcastChannel("joko.task-draft-presence");
            this.#archiveChannel.onmessage = () => { for (const refresh of this.#archiveChanges) refresh(); };
          } catch { /* Each window also owns its independent authenticated activity stream. */ }
        }
        this.offlineTaskInputChanges.addEventListener("change", changed);
        return () => {
          this.offlineTaskInputChanges.removeEventListener("change", changed);
          this.#archiveChanges.delete(changed);
          if (!this.#archiveChanges.size) { this.#archiveChannel?.close(); this.#archiveChannel = undefined; }
        };
      }
    };
  }

  async #protectedTaskIds(profile: ConnectionProfile): Promise<string[]> {
    const tx = this.#database.transaction([PROFILE_STORE, DRAFT_STORE]), done = transactionDone(tx);
    const store = tx.objectStore(DRAFT_STORE), owner = JSON.stringify([profile.serverId, profile.id]).slice(0, -1) + ",";
    const range = (prefix: string) => IDBKeyRange.bound(prefix, prefix + "\uffff");
    const ids = new Set<string>();
    const retain = (key: string, index: number) => {
      const row = JSON.parse(key) as unknown;
      if (!Array.isArray(row) || !validConnectionIdentity(row[index], 512)) throw new Error("Unrecognized task draft identity.");
      ids.add(row[index]);
    };
    // Visit one body at a time. Attachment bytes never leave the device.
    const drafts = new Promise<void>((resolve, reject) => {
      const cursor = store.openCursor(range(owner));
      cursor.onerror = () => reject(cursor.error);
      cursor.onsuccess = () => {
        try {
          const item = cursor.result;
          if (!item) { resolve(); return; }
          if (protectsTaskDraft(currentDraftRecord(item.value)?.draft)) retain(String(item.key), 2);
          item.continue();
        } catch (error) { reject(error); }
      };
    });
    const admission = taskInputProfilePrefix(profile);
    const pending = ["message-edit-v1:", "history-rewind-v1:", admission, "[\"side-chat-v1\",", "[\"message-fork-v1\","].map(async prefix => {
      const nested = prefix.startsWith("[");
      const keys = await requestResult(store.getAllKeys(range(prefix + (nested ? owner.slice(1) : owner))));
      for (const raw of keys) {
        const key = String(raw);
        if (nested) retain(key, 3);
        else if (prefix !== admission) retain(key.slice(prefix.length), 2);
        else {
          const [identity, operation] = key.slice(prefix.length).split("\u0000");
          if (identity && operation) retain(identity, 2);
        }
      }
    });
    const [current] = await Promise.all([requestResult<ConnectionProfile | undefined>(tx.objectStore(PROFILE_STORE).get(profile.id)), drafts, done, ...pending]);
    if (!current || extensionSettingsProfileKey(current) !== extensionSettingsProfileKey(profile)) throw new Error("The original draft profile changed.");
    return [...ids];
  }
  readonly offlineTaskInputChanges = new EventTarget();
  readonly queuedTaskCreationChanges = new EventTarget();
  readonly #volatileMachineCaches = new Map<string, MachineCacheView>();
  #entryChanges: Promise<unknown> = Promise.resolve();
  async withConnectionEntryLock<T>(profileId: string, action: () => Promise<T>): Promise<T> {
    if (navigator.locks) return await navigator.locks.request(`joko.node-entries:${profileId}`, action);
    const result = this.#entryChanges.then(action, action);
    this.#entryChanges = result.catch(() => undefined); return result;
  }
  async readConnectionEntries(profile: ConnectionProfile): Promise<SavedConnectionEntries | undefined> {
    try { return await this.#readConnectionEntries(profile); }
    catch { return undefined; }
  }

  async #readConnectionEntries(profile: ConnectionProfile): Promise<SavedConnectionEntries | undefined> {
    const owner = entriesOwner(profile), aad = connectionEntryOwnerKey(owner), id = `entries_${profile.id}`;
    let raw: string | undefined;
    if (window.jokoDesktop?.credentials) raw = await window.jokoDesktop.credentials.get(await connectionEntriesCredentialId(profile.id));
    else if (persistentWebSecretEncryptionAvailable()) {
      const encrypted = await this.get<EncryptedSecret>(SECRET_STORE, id);
      if (encrypted) raw = new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: encrypted.iv,
        additionalData: new TextEncoder().encode(aad) }, await this.originKey(), encrypted.ciphertext));
    } else raw = this.#volatileSecrets.get(id);
    return raw === undefined ? undefined : parseSavedConnectionEntries(JSON.parse(raw), owner);
  }
  async writeConnectionEntries(profile: ConnectionProfile, entries: SavedConnectionEntries): Promise<void> {
    const owner = entriesOwner(profile), aad = connectionEntryOwnerKey(owner), id = `entries_${profile.id}`;
    const raw = JSON.stringify(parseSavedConnectionEntries(entries, owner));
    if (window.jokoDesktop?.credentials) { await window.jokoDesktop.credentials.set(await connectionEntriesCredentialId(profile.id), raw); return; }
    if (!persistentWebSecretEncryptionAvailable()) throw new Error('Preparing backup entrances requires persistent protected storage.');
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(aad) }, await this.originKey(), new TextEncoder().encode(raw));
    await this.put(SECRET_STORE, id, { profileId: profile.id, iv: iv.buffer.slice(iv.byteOffset, iv.byteOffset + iv.byteLength), ciphertext } satisfies EncryptedSecret);
  }
  async readDeviceAuthorization(): Promise<DeviceAuthorizationDraft | undefined> {
    const raw = await this.readProtectedDeviceDraft(AUTHORIZATION_DRAFT_KEY);
    return raw === undefined ? undefined : parseDeviceAuthorizationDraft(raw);
  }
  async writeDeviceAuthorization(draft: DeviceAuthorizationDraft | undefined): Promise<void> {
    await this.writeProtectedDeviceDraft(AUTHORIZATION_DRAFT_KEY, draft ? parseDeviceAuthorizationDraft(draft) : undefined);
  }
  async readDeviceTransportRequest(): Promise<import('@joko/connection-transport/device-authorization').DeviceTransportRequestDraft | undefined> {
    const raw = await this.readProtectedDeviceDraft('device-transport-request-v1');
    return raw === undefined ? undefined : (await import('@joko/connection-transport/device-authorization')).parseDeviceTransportRequestDraft(raw);
  }
  async writeDeviceTransportRequest(draft: import('@joko/connection-transport/device-authorization').DeviceTransportRequestDraft | undefined): Promise<void> {
    await this.writeProtectedDeviceDraft('device-transport-request-v1', draft ? (await import('@joko/connection-transport/device-authorization')).parseDeviceTransportRequestDraft(draft) : undefined);
  }
  private async readProtectedDeviceDraft(key: string): Promise<unknown> {
    try { return await this.#readProtectedDeviceDraft(key); }
    catch { return undefined; }
  }

  async #readProtectedDeviceDraft(key: string): Promise<unknown> {
    const desktop = window.jokoDesktop?.credentials;
    let raw: string | undefined;
    if (desktop) raw = await desktop.get(key);
    else if (persistentWebSecretEncryptionAvailable()) {
      const value = await this.get<EncryptedSecret>(SECRET_STORE, key);
      if (value) raw = new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: value.iv,
        additionalData: new TextEncoder().encode(key) }, await this.originKey(), value.ciphertext));
    } else raw = this.#volatileSecrets.get(key);
    return raw === undefined ? undefined : JSON.parse(raw);
  }
  private async writeProtectedDeviceDraft(key: string, draft: unknown): Promise<void> {
    const desktop = window.jokoDesktop?.credentials;
    if (!draft) {
      if (desktop) await desktop.delete(key);
      this.#volatileSecrets.delete(key);
      const transaction = this.#database.transaction(SECRET_STORE, 'readwrite');
      transaction.objectStore(SECRET_STORE).delete(key);
      await transactionDone(transaction);
      return;
    }
    const raw = JSON.stringify(draft);
    if (desktop) {
      if ((await window.jokoDesktop!.appInfo.get()).persistentCredentialStorage !== true) throw new Error('Device approval requires persistent protected credential storage.');
      await desktop.set(key, raw); return;
    }
    if (!persistentWebSecretEncryptionAvailable()) throw new Error('Device approval requires a secure browser context or the Desktop app. Use manual pairing on this page.');
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv,
      additionalData: new TextEncoder().encode(key) }, await this.originKey(), new TextEncoder().encode(raw));
    await this.put(SECRET_STORE, key, { profileId: key,
      iv: iv.buffer.slice(iv.byteOffset, iv.byteOffset + iv.byteLength), ciphertext } satisfies EncryptedSecret);
  }
  readonly #database: IDBDatabase;
  readonly #volatileSecrets = new Map<string, string>();
  #rendererDocument?: { storeId: string; approvals: Map<string, { bodyHash: string; expiresAt: number; current(): void }> };

  get rendererDocumentStoreId(): string | undefined { return this.#rendererDocument?.storeId; }
  bindRendererDocument(storeId: string): () => void {
    if (!isDesktopAppearanceStoreId(storeId)) throw new Error("Invalid application database identity.");
    const document = { storeId, approvals: new Map<string, { bodyHash: string; expiresAt: number; current(): void }>() };
    this.#rendererDocument = document;
    return () => { if (this.#rendererDocument === document) this.#rendererDocument = undefined; };
  }
  approveRendererPreferences(storeId: string, operationKey: string, bodyHash: string, expiresAt: number, current: () => void) {
    current();
    const owner = this.#rendererDocument;
    if (!owner || owner.storeId !== storeId || !/^[0-9a-f]{64}$/.test(operationKey) || !/^[0-9a-f]{64}$/.test(bodyHash)
      || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) throw new Error("Review these preferences again on this Desktop.");
    for (const [key, approval] of owner.approvals) if (approval.expiresAt <= Date.now()) owner.approvals.delete(key);
    owner.approvals.set(operationKey, { bodyHash, expiresAt, current });
  }

  private constructor(database: IDBDatabase) {
    this.#database = database;
  }

  static async open(): Promise<LocalState> {
    const database = await openCurrentDatabase();
    return new LocalState(database);
  }

  async listProfiles(): Promise<readonly ConnectionProfile[]> {
    const values = await this.getAll<unknown>(PROFILE_STORE);
    return values.map(normalizeConnectionProfile).filter((value): value is ConnectionProfile => value !== undefined);
  }

  async claimIrohRelayRequest(profile: ConnectionProfile, input: RetainedIrohRelayRequest): Promise<RetainedIrohRelayRequest> {
    const key = this.irohRelayRequestKey(profile, input), transaction = this.#database.transaction(DRAFT_STORE, 'readwrite'), store = transaction.objectStore(DRAFT_STORE);
    const done = transactionDone(transaction);
    try {
      const retained = retainIrohRelayRequest(await requestResult(store.get(key)), input);
      store.put(retained, key); await done; return retained;
    } catch (error) { try { transaction.abort(); } catch { /* Already completed or aborted. */ } await done.catch(() => undefined); throw error; }
  }

  async confirmIrohRelayRequest(profile: ConnectionProfile, input: RetainedIrohRelayRequest, expiresAt: number): Promise<void> {
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0 || expiresAt > Date.now() + 86_400_000) throw new Error('The relay invitation receipt has an invalid expiry.');
    const key = this.irohRelayRequestKey(profile, input), transaction = this.#database.transaction(DRAFT_STORE, 'readwrite'), store = transaction.objectStore(DRAFT_STORE);
    const done = transactionDone(transaction);
    try {
      const existing: unknown = await requestResult(store.get(key));
      if (existing === undefined) throw new Error('The original relay invitation request is unavailable.');
      if (existing === null || typeof existing !== 'object' || (existing as { requestId?: unknown }).requestId !== input.requestId
        || (existing as { expiresAt?: unknown }).expiresAt !== undefined && (existing as { expiresAt?: unknown }).expiresAt !== expiresAt) throw new Error('The relay invitation receipt conflicts with its retained request.');
      const retained = retainIrohRelayRequest(existing, input);
      if (retained.requestId !== input.requestId) throw new Error('The relay invitation receipt belongs to another request.');
      store.put({ ...retained, expiresAt }, key); await done;
    } catch (error) { try { transaction.abort(); } catch { /* Already completed or aborted. */ } await done.catch(() => undefined); throw error; }
  }

  private irohRelayRequestKey(profile: ConnectionProfile, input: RetainedIrohRelayRequest): string {
    return `iroh-relay-request\u0000${JSON.stringify([profile.id, profile.origin, profile.serverId, profile.endpointPublicKey, profile.transportKind ?? 'https', input.nodeEndpointId, input.recipientEndpointId])}`;
  }

  async taskSharingActions(owner: string): Promise<readonly PendingTaskSharingAction[]> {
    const prefix = `task-sharing-actions\u0000${owner}\u0000`;
    const transaction = this.#database.transaction(DRAFT_STORE, "readonly");
    const rows = await requestResult<unknown[]>(transaction.objectStore(DRAFT_STORE).getAll(IDBKeyRange.bound(prefix, `${prefix}\uffff`), 129));
    await transactionDone(transaction);
    if (rows.length > 128) throw new Error("Too many unresolved sharing actions. Check their original results first.");
    return rows.map(value => {
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("The saved sharing action is invalid.");
      const row = value as Record<string, unknown>;
      if (Object.keys(row).sort().join(",") !== "kind,operationId" || typeof row["operationId"] !== "string"
        || !/^[0-9a-f-]{36}$/iu.test(row["operationId"]) || typeof row["kind"] !== "string"
        || !["create", "invite", "remove", "end", "endAll", "leave", "join"].includes(row["kind"])) throw new Error("The saved sharing action is invalid.");
      return row as unknown as PendingTaskSharingAction;
    });
  }
  async pendingSetupSettingsGroups(profile: ConnectionProfile): Promise<SetupGroupOperation[]> {
    const pending: SetupGroupOperation[] = [];
    for (const groupId of setupGroupIds) {
      const saved = await this.get<unknown>(DRAFT_STORE, setupSettingsOperationKey(profile, groupId));
      if (saved !== undefined) pending.push(readSetupGroupOperation(groupId, saved));
    }
    return pending;
  }

  async pendingSetupSkills(profile: ConnectionProfile): Promise<SetupSkillOperation[]> {
    return this.pendingSetupMarketOperations(profile, "setup-skill", validSetupSkillOperation);
  }

  async pendingSetupExtensions(profile: ConnectionProfile): Promise<SetupExtensionOperation[]> {
    return this.pendingSetupMarketOperations(profile, "setup-extension", validSetupExtensionOperation);
  }

  async pendingSetupGitSources(profile: ConnectionProfile): Promise<SetupGitOperation[]> {
    return this.pendingSetupMarketOperations(profile, "setup-git-catalog", validSetupGitOperation);
  }

  async pendingSetupMcpServers(profile: ConnectionProfile): Promise<SetupMcpOperation[]> {
    return this.pendingSetupMarketOperations(profile, "setup-mcp", validSetupMcpOperation);
  }

  async pendingSetupProviders(profile: ConnectionProfile): Promise<SetupProviderOperation[]> {
    return this.pendingSetupMarketOperations(profile, "setup-provider", validSetupProviderOperation);
  }

  private async pendingSetupMarketOperations<T>(profile: ConnectionProfile, kind: string, valid: (row: unknown) => row is T): Promise<T[]> {
    const prefix = kind + "\u0000" + extensionSettingsProfileKey(profile) + "\u0000";
    const tx = this.#database.transaction(DRAFT_STORE), done = transactionDone(tx);
    const rows: unknown[] = await requestResult(tx.objectStore(DRAFT_STORE).getAll(IDBKeyRange.bound(prefix, prefix + "\uffff")));
    await done;
    if (!rows.every(valid)) throw new Error("The saved setup operation is invalid.");
    return rows;
  }

  async writeSetupSkillOperation(profile: ConnectionProfile, record: SetupSkillOperation, action: "claim" | "finish") {
    return this.writeSetupMarketOperation(profile, "setup-skill", JSON.stringify([record.backendId, record.name]), record, action, validSetupSkillOperation);
  }

  async writeSetupExtensionOperation(profile: ConnectionProfile, record: SetupExtensionOperation, action: "claim" | "finish") {
    return this.writeSetupMarketOperation(profile, "setup-extension", JSON.stringify([record.backendId, record.name]), record, action, validSetupExtensionOperation);
  }

  async writeSetupGitSource(profile: ConnectionProfile, record: SetupGitOperation, action: "claim" | "finish") {
    return this.writeSetupMarketOperation(profile, "setup-git-catalog", record.name, record, action, validSetupGitOperation);
  }

  async writeSetupMcpServer(profile: ConnectionProfile, record: SetupMcpOperation, action: "claim" | "finish") {
    return this.writeSetupMarketOperation(profile, "setup-mcp", record.server.mcpServerId, record, action, validSetupMcpOperation);
  }

  async writeSetupProvider(profile: ConnectionProfile, record: SetupProviderOperation, action: "claim" | "finish") {
    return this.writeSetupMarketOperation(profile, "setup-provider", record.itemKey, record, action, validSetupProviderOperation);
  }

  private async writeSetupMarketOperation<T extends { operationId: string }>(profile: ConnectionProfile,
    kind: string, identity: string, record: T, action: "claim" | "finish", valid: (row: unknown) => row is T) {
    if (!valid(record)) throw new Error("The setup operation is invalid.");
    const key = kind + "\u0000" + extensionSettingsProfileKey(profile) + "\u0000" + identity;
    const tx = this.#database.transaction(DRAFT_STORE, "readwrite"), done = transactionDone(tx), store = tx.objectStore(DRAFT_STORE);
    const saved: unknown = await requestResult(store.get(key));
    if (action === "claim" && saved === undefined) store.add(record, key);
    if (action === "finish" && valid(saved) && saved.operationId === record.operationId) store.delete(key);
    await done;
    if (action === "claim" && saved !== undefined) throw new Error("Check the original setup operation before starting another.");
  }

  async memoryTidyOperation(profile: ConnectionProfile, action: "read" | "claim" | "finish", id?: string): Promise<string | undefined> {
    const tx = this.#database.transaction(DRAFT_STORE, action === "read" ? "readonly" : "readwrite"), done = transactionDone(tx);
    const store = tx.objectStore(DRAFT_STORE), key = "memory-tidy\u0000" + extensionSettingsProfileKey(profile);
    const saved: unknown = await requestResult(store.get(key));
    if (saved !== undefined && typeof saved !== "string") throw new Error("The original memory tidy operation is invalid.");
    if (action === "claim" && !saved && id) store.put(id, key);
    if (action === "finish" && id && saved === id) store.delete(key);
    await done;
    return action === "claim" ? saved ?? id : saved;
  }

  async hasSeenSetupPreview(profile: ConnectionProfile): Promise<boolean> {
    return await this.get<boolean>(DRAFT_STORE, "setup-first-preview\u0000" + extensionSettingsProfileKey(profile)) === true;
  }

  async claimSetupPreview(profile: ConnectionProfile, current: () => boolean): Promise<boolean> {
    const tx = this.#database.transaction(DRAFT_STORE, "readwrite"), done = transactionDone(tx);
    const store = tx.objectStore(DRAFT_STORE), key = "setup-first-preview\u0000" + extensionSettingsProfileKey(profile);
    const saved: unknown = await requestResult(store.get(key));
    const claimed = saved !== true && current();
    if (claimed) store.put(true, key);
    await done;
    return claimed;
  }

  async claimSetupSettingsGroup(profile: ConnectionProfile, operation: SetupGroupOperation & { readonly intentDigest: string }): Promise<void> {
    const transaction = this.#database.transaction(DRAFT_STORE, "readwrite");
    const done = transactionDone(transaction);
    transaction.objectStore(DRAFT_STORE).add({ operationId: operation.operationId, intentDigest: operation.intentDigest }, setupSettingsOperationKey(profile, operation.groupId));
    await done;
  }

  async finishSetupSettingsGroup(profile: ConnectionProfile, operation: SetupGroupOperation): Promise<void> {
    const transaction = this.#database.transaction(DRAFT_STORE, "readwrite"), done = transactionDone(transaction);
    const store = transaction.objectStore(DRAFT_STORE), key = setupSettingsOperationKey(profile, operation.groupId);
    const saved: unknown = await requestResult(store.get(key));
    if (saved !== undefined && readSetupGroupOperation(operation.groupId, saved).operationId === operation.operationId) store.delete(key);
    await done;
  }

  async readExtensionSettingsOperation(profile: ConnectionProfile, extensionId: string): Promise<PendingExtensionSettingsOperation | undefined> {
    const value = await this.get<unknown>(DRAFT_STORE, extensionSettingsOperationKey(profile, extensionId));
    if (value === undefined) return;
    const record = parsePendingExtensionSettingsOperation(value);
    if (JSON.stringify(record.profile) !== extensionSettingsProfileKey(profile) || record.extensionId !== extensionId) throw new Error("The saved plugin settings operation belongs to another source.");
    return record;
  }
  async claimExtensionSettingsOperation(profile: ConnectionProfile, input: PendingExtensionSettingsOperation): Promise<void> {
    const record = parsePendingExtensionSettingsOperation(input);
    if (JSON.stringify(record.profile) !== extensionSettingsProfileKey(profile)) throw new Error("The plugin settings operation belongs to another connection.");
    const transaction = this.#database.transaction(DRAFT_STORE, "readwrite"), store = transaction.objectStore(DRAFT_STORE), done = transactionDone(transaction);
    try {
      const key = extensionSettingsOperationKey(profile, record.extensionId), previous: unknown = await requestResult(store.get(key));
      if (previous !== undefined && !sameExtensionSettingsOperation(parsePendingExtensionSettingsOperation(previous), record)) throw new Error("Check the original plugin settings operation before starting another change.");
      store.put(record, key); await done;
    } catch (error) { try { transaction.abort(); } catch { /* The original transaction may have completed. */ } await done.catch(() => undefined); throw error; }
  }
  async finishExtensionSettingsOperation(profile: ConnectionProfile, input: PendingExtensionSettingsOperation): Promise<void> {
    const record = parsePendingExtensionSettingsOperation(input);
    if (JSON.stringify(record.profile) !== extensionSettingsProfileKey(profile)) throw new Error("The plugin settings receipt belongs to another connection.");
    const transaction = this.#database.transaction(DRAFT_STORE, "readwrite"), store = transaction.objectStore(DRAFT_STORE), done = transactionDone(transaction);
    try {
      const key = extensionSettingsOperationKey(profile, record.extensionId), previous: unknown = await requestResult(store.get(key));
      if (previous !== undefined && !sameExtensionSettingsOperation(parsePendingExtensionSettingsOperation(previous), record)) throw new Error("The original plugin settings operation changed before its receipt was confirmed.");
      if (previous !== undefined) store.delete(key); await done;
    } catch (error) { try { transaction.abort(); } catch { /* The original transaction may have completed. */ } await done.catch(() => undefined); throw error; }
  }
  async saveTaskSharingAction(owner: string, action: PendingTaskSharingAction): Promise<void> {
    await this.put(DRAFT_STORE, `task-sharing-actions\u0000${owner}\u0000${action.operationId}`, action);
  }
  async finishTaskSharingAction(owner: string, operationId: string): Promise<void> {
    const transaction = this.#database.transaction(DRAFT_STORE, "readwrite");
    transaction.objectStore(DRAFT_STORE).delete(`task-sharing-actions\u0000${owner}\u0000${operationId}`);
    await transactionDone(transaction);
  }

  async taskSharingOperations(source: string): Promise<readonly string[]> {
    const prefix = `task-sharing-operations\u0000${source}\u0000`;
    const transaction = this.#database.transaction(DRAFT_STORE, "readonly");
    const rows = await requestResult<unknown[]>(transaction.objectStore(DRAFT_STORE).getAll(IDBKeyRange.bound(prefix, `${prefix}\uffff`), 129));
    await transactionDone(transaction);
    if (rows.length > 128 || rows.some(value => typeof value !== "string" || !/^[0-9a-f-]{36}$/iu.test(value))) throw new Error("The shared task operation journal is invalid.");
    return rows as string[];
  }
  async setTaskSharingOperation(source: string, operationId: string, pending: boolean): Promise<void> {
    const key = `task-sharing-operations\u0000${source}\u0000${operationId}`;
    if (pending) { await this.put(DRAFT_STORE, key, operationId); return; }
    const transaction = this.#database.transaction(DRAFT_STORE, "readwrite");
    transaction.objectStore(DRAFT_STORE).delete(key); await transactionDone(transaction);
  }

  #usesPersistentMachineCache(): boolean {
    return window.jokoDesktop?.credentials !== undefined || persistentWebSecretEncryptionAvailable();
  }

  async listMachineCaches(): Promise<readonly MachineCacheView[]> {
    if (!this.#usesPersistentMachineCache()) {
      return [...this.#volatileMachineCaches.values()];
    }
    const values = await this.getAll<unknown>(MACHINE_CACHE_STORE);
    const normalized = values.map(normalizeMachineCache).filter((value): value is MachineCacheView => value !== undefined);
    const desktop = window.jokoDesktop?.credentials;
    if (desktop !== undefined) {
      const profiles = new Map((await this.listProfiles()).map(profile => [profile.id, profile]));
      const verified = await Promise.all(normalized.map(async cache => {
        const profile = profiles.get(cache.profileId);
        try { return profile && (await this.readAuthKey(profile)) ? cache : undefined; } catch { return undefined; }
      }));
      return verified.filter((cache): cache is MachineCacheView => cache !== undefined);
    }
    const transaction = this.#database.transaction(SECRET_STORE, "readonly");
    const secretKeys = await requestResult<IDBValidKey[]>(transaction.objectStore(SECRET_STORE).getAllKeys());
    await transactionDone(transaction);
    const secretIds = new Set(secretKeys.filter((key): key is string => typeof key === "string"));
    return normalized.filter((cache) => this.#volatileSecrets.has(cache.profileId) || secretIds.has(cache.profileId));
  }

  async saveMachineCache(cache: MachineCacheView): Promise<void> {
    const normalized = normalizeMachineCache(cache);
    if (normalized === undefined) throw new Error("The machine cache is invalid.");
    if (!this.#usesPersistentMachineCache()) {
      const current = this.#volatileMachineCaches.get(normalized.profileId);
      if (machineCacheCanReplace(current, normalized)) {
        this.#volatileMachineCaches.set(normalized.profileId, normalized);
      }
      const transaction = this.#database.transaction(MACHINE_CACHE_STORE, "readwrite");
      transaction.objectStore(MACHINE_CACHE_STORE).delete(normalized.profileId);
      await transactionDone(transaction);
      return;
    }
    const transaction = this.#database.transaction(MACHINE_CACHE_STORE, "readwrite");
    const rows = transaction.objectStore(MACHINE_CACHE_STORE);
    const current = normalizeMachineCache(await requestResult(rows.get(normalized.profileId)));
    if (machineCacheCanReplace(current, normalized)) rows.put(normalized, normalized.profileId);
    await transactionDone(transaction);
  }

  async deleteMachineCache(profileId: string, owner?: ConnectionProfile): Promise<void> {
    const volatile = this.#volatileMachineCaches.get(profileId);
    if (volatile !== undefined && (!owner || volatile.serverId === owner.serverId && volatile.origin === owner.origin
      && (volatile.deviceId === undefined || volatile.deviceId === owner.deviceId))) {
      this.#volatileMachineCaches.delete(profileId);
    }
    const transaction = this.#database.transaction(MACHINE_CACHE_STORE, "readwrite");
    const rows = transaction.objectStore(MACHINE_CACHE_STORE);
    const cache = owner ? normalizeMachineCache(await requestResult(rows.get(profileId))) : undefined;
    if (!owner || cache && cache.serverId === owner.serverId && cache.origin === owner.origin
      && (cache.deviceId === undefined || cache.deviceId === owner.deviceId)) rows.delete(profileId);
    await transactionDone(transaction);
  }

  async saveProfile(profile: ConnectionProfile, authKey: string): Promise<void> {
    const normalized = normalizeConnectionProfile(profile);
    if (normalized === undefined) throw new Error("The connection profile is invalid.");
    await this.saveEndpointTransport(normalized);
    const desktop = window.jokoDesktop;
    const desktopCredentials = desktop?.credentials;
    if (desktopCredentials !== undefined) {
      if (normalized.managedLocal === true && desktop?.managedOrchestrator !== undefined) {
        // The managed host commits its credential before it exposes the connection.
        // Saving the renderer's profile must not replace that native record during another window's read.
        const currentAuthKey = await this.readAuthKey(normalized);
        if (currentAuthKey === undefined || currentAuthKey !== authKey) throw new Error("The managed connection credential changed before saving the profile.");
      } else {
        await desktopCredentials.set(normalized.id, authKey);
      }
      await this.put(PROFILE_STORE, normalized.id, normalized);
      return;
    }
    if (!persistentWebSecretEncryptionAvailable()) {
      const transaction = this.#database.transaction([PROFILE_STORE, SECRET_STORE], "readwrite");
      transaction.objectStore(PROFILE_STORE).put(normalized, normalized.id);
      transaction.objectStore(SECRET_STORE).delete(normalized.id);
      await transactionDone(transaction);
      // Plain-LAN Web pages are not secure contexts. Keep the Auth Key only
      // for this tab rather than weakening the credential-at-rest boundary.
      this.#volatileSecrets.set(normalized.id, authKey);
      return;
    }
    const key = await this.originKey();
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(credentialOwner(normalized)) },
      key,
      new TextEncoder().encode(authKey)
    );
    const transaction = this.#database.transaction([PROFILE_STORE, SECRET_STORE], "readwrite");
    transaction.objectStore(PROFILE_STORE).put(normalized, normalized.id);
    transaction.objectStore(SECRET_STORE).put({
      profileId: normalized.id,
      iv: iv.buffer.slice(iv.byteOffset, iv.byteOffset + iv.byteLength),
      ciphertext
    } satisfies EncryptedSecret, normalized.id);
    await transactionDone(transaction);
  }

  /** Locator secrets may be read before the anonymous proof; the Auth Key may not. */
  async loadEndpointTransport(profile: ConnectionProfile): Promise<void> {
    if (profile.transportKind === undefined || profile.transportKind === 'https') {
      if (profile.endpointPublicKey !== undefined) selectEndpointTransport(profile.origin, profile.endpointPublicKey, 'https');
      return;
    }
    if (profile.endpointPublicKey === undefined) throw new Error('The selected transport requires a trusted node public key.');
    if (profile.transportKind === 'webrtc') { selectEndpointTransport(profile.origin, profile.endpointPublicKey, 'webrtc'); return; }
    const recordId = `transport:${profile.id}`;
    const desktop = window.jokoDesktop?.credentials;
    let raw = this.#volatileSecrets.get(recordId);
    if (desktop !== undefined) raw = await desktop.get(await endpointTransportCredentialId(profile.id));
    else if (raw === undefined && persistentWebSecretEncryptionAvailable()) {
      const encrypted = await this.get<EncryptedSecret>(SECRET_STORE, recordId);
      if (encrypted !== undefined) {
        try {
          raw = new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: encrypted.iv,
            additionalData: new TextEncoder().encode(endpointTransportOwner(profile)) }, await this.originKey(), encrypted.ciphertext));
        } catch { throw new Error('The protected transport locator could not be read. Import the trusted invitation again.'); }
      }
    }
    if (raw === undefined) throw new Error('The protected transport locator is unavailable. Import the trusted invitation again.');
    let value: unknown;
    try { value = JSON.parse(raw); } catch { throw new Error('The protected transport locator is invalid.'); }
    if (value === null || typeof value !== 'object' || Array.isArray(value) || (value as { owner?: unknown }).owner !== endpointTransportOwner(profile)) throw new Error('The protected transport locator does not match this connection owner.');
    const transport = normalizeEndpointTransport((value as { transport?: unknown }).transport);
    if (transport.kind !== profile.transportKind) throw new Error('The protected locator belongs to another connection transport.');
    rememberEndpointTransport(profile.origin, profile.endpointPublicKey, transport);
  }

  async saveEndpointTransport(profile: ConnectionProfile): Promise<void> {
    if (profile.transportKind === undefined || profile.transportKind === 'https' || profile.transportKind === 'webrtc') return;
    if (profile.endpointPublicKey === undefined) throw new Error('The selected transport requires a trusted node public key.');
    const transport = trustedEndpointTransport(profile.origin, profile.endpointPublicKey, profile.transportKind);
    if (transport === undefined) throw new Error('The private transport locator is unavailable.');
    const raw = JSON.stringify({ owner: endpointTransportOwner(profile), transport }), recordId = `transport:${profile.id}`;
    const desktop = window.jokoDesktop?.credentials;
    if (desktop !== undefined) { await desktop.set(await endpointTransportCredentialId(profile.id), raw); return; }
    if (!persistentWebSecretEncryptionAvailable()) { this.#volatileSecrets.set(recordId, raw); return; }
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(endpointTransportOwner(profile)) }, await this.originKey(), new TextEncoder().encode(raw));
    await this.put(SECRET_STORE, recordId, { profileId: profile.id, iv: iv.buffer.slice(iv.byteOffset, iv.byteOffset + iv.byteLength), ciphertext } satisfies EncryptedSecret);
  }

  async readAuthKey(profile: ConnectionProfile): Promise<string | undefined> {
    const desktop = window.jokoDesktop;
    if (profile.managedLocal === true && desktop?.managedOrchestrator !== undefined) {
      // Desktop owns this bootstrap credential before the first profile save,
      // and can restart its service on a different loopback port. Match the
      // current host identity before releasing the key to either occurrence.
      const managed = await desktop.managedOrchestrator.getConnection();
      if (!managed || managed.profileId !== profile.id || managed.deviceId !== profile.deviceId
        || managed.serverId !== profile.serverId || managed.origin !== profile.origin
        || managed.endpointPublicKey !== profile.endpointPublicKey || (profile.transportKind ?? 'https') !== 'https') return undefined;
      rememberEndpointTrust(profile);
      return desktop.credentials.get(profile.id);
    }
    const saved = normalizeConnectionProfile(await this.get(PROFILE_STORE, profile.id));
    if (!saved || credentialOwner(saved) !== credentialOwner(profile)) return undefined;
    if (saved.origin !== profile.origin || (saved.transportKind ?? 'https') !== (profile.transportKind ?? 'https')) {
      if (!profile.endpointPublicKey) return undefined;
      const entries = await this.readConnectionEntries(profile);
      if (!entries?.entries.some(entry => entry.prepared && entry.origin === profile.origin && entry.kind === (profile.transportKind ?? 'https')
        && (entry.id === entries.preferredId || entries.backupIds.includes(entry.id)))) return undefined;
    }
    rememberEndpointTrust(profile);
    const desktopCredentials = window.jokoDesktop?.credentials;
    if (desktopCredentials !== undefined) return desktopCredentials.get(profile.id);
    const volatile = this.#volatileSecrets.get(profile.id);
    if (volatile !== undefined) return volatile;
    if (!persistentWebSecretEncryptionAvailable()) return undefined;
    const encrypted = await this.get<EncryptedSecret>(SECRET_STORE, profile.id);
    if (encrypted === undefined) return undefined;
    try {
      const plaintext = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: encrypted.iv, additionalData: new TextEncoder().encode(credentialOwner(profile)) },
        await this.originKey(),
        encrypted.ciphertext
      );
      return new TextDecoder().decode(plaintext);
    } catch {
      return undefined;
    }
  }

  async deleteAuthKey(profileId: string): Promise<void> {
    await this.#deleteConnectionState(profileId, false);
  }

  async deleteProfile(selection: string | ConnectionProfile): Promise<void> {
    if (typeof selection === "string") await this.#deleteConnectionState(selection, true);
    else await this.#deleteConnectionState(selection.id, true, selection);
  }

  async #deleteConnectionState(id: string, forget: boolean, expected?: ConnectionProfile): Promise<void> {
    const profiles = await this.listProfiles();
    const original = profiles.find(profile => profile.id === id);
    if (expected) assertSavedConnectionOwner(expected, original);
    const aliases = original?.endpointPublicKey ? await this.readConnectionEntries(original) : undefined;
    this.#volatileMachineCaches.delete(id);
    this.#volatileSecrets.delete(`entries_${id}`);
    this.#volatileSecrets.delete(id);
    this.#volatileSecrets.delete(`transport:${id}`);
    const desktop = window.jokoDesktop?.credentials;
    if (desktop) await Promise.allSettled([
      Promise.resolve().then(() => desktop.delete(id)),
      connectionEntriesCredentialId(id).then(key => desktop.delete(key)),
      endpointTransportCredentialId(id).then(key => desktop.delete(key))
    ]);
    const transaction = this.#database.transaction([PROFILE_STORE, SECRET_STORE, MACHINE_CACHE_STORE, DRAFT_STORE], "readwrite");
    if (forget) transaction.objectStore(PROFILE_STORE).delete(id);
    transaction.objectStore(SECRET_STORE).delete(`entries_${id}`);
    transaction.objectStore(SECRET_STORE).delete(id);
    transaction.objectStore(SECRET_STORE).delete(`transport:${id}`);
    transaction.objectStore(MACHINE_CACHE_STORE).delete(id);
    if (original) removeProfileDrafts(transaction.objectStore(DRAFT_STORE), original);
    await transactionDone(transaction);
    if (original?.endpointPublicKey) {
      const remaining = profiles.filter(profile => profile.id !== id && profile.endpointPublicKey === original.endpointPublicKey);
      const shared = new Set(remaining.map(profile => endpointOrigin(profile.origin)));
      const remainingEntries = await Promise.all(remaining.map(profile => this.readConnectionEntries(profile)));
      for (const directory of remainingEntries) for (const entry of directory?.entries ?? []) shared.add(endpointOrigin(entry.origin));
      for (const origin of [original.origin, ...(aliases?.entries.map(entry => entry.origin) ?? [])]) {
        if (!shared.has(endpointOrigin(origin))) retireEndpointTrust({ ...original, origin });
      }
    }
    await removeProfileStorage(id, original);
  }

  async listPendingPairedDrafts(profile: ConnectionProfile): Promise<PendingPairedDraft[]> {
    const prefix = "paired-outbox:" + JSON.stringify([profile.serverId, profile.id]).slice(0, -1) + ",";
    const tx = this.#database.transaction(DRAFT_STORE), done = transactionDone(tx);
    const rows = await requestResult<PendingPairedDraft[]>(tx.objectStore(DRAFT_STORE).getAll(IDBKeyRange.bound(prefix, prefix + "\uffff")));
    await done;
    return rows.filter(row => row.owner === extensionSettingsProfileKey(profile));
  }

  async pendingPairedDraftCurrent(profile: ConnectionProfile, row: PendingPairedDraft, finish = false): Promise<boolean> {
    const key = sessionDraftKey(profile.serverId, profile.id, row.id, "application");
    const tx = this.#database.transaction([PROFILE_STORE, DRAFT_STORE], finish ? "readwrite" : "readonly"), done = transactionDone(tx);
    const store = tx.objectStore(DRAFT_STORE);
    const [saved, owner, draft] = await Promise.all([requestResult<PendingPairedDraft | undefined>(store.get("paired-outbox:" + key)),
      requestResult<ConnectionProfile | undefined>(tx.objectStore(PROFILE_STORE).get(profile.id)),
      !finish && requestResult<ComposerDraftRecord | undefined>(store.get(key))]);
    const current = !!owner && extensionSettingsProfileKey(owner) === row.owner && saved?.owner === row.owner
      && saved.id === row.id && saved.revision === row.revision && saved.generation === row.generation
      && saved.targetId === row.targetId && saved.backendId === row.backendId;
    if (finish && current) store.delete("paired-outbox:" + key);
    await done;
    return current && (finish || !!draft && draft.revision === row.revision);
  }

  async pendingNewComposerDraft(profile: ConnectionProfile) {
    const key = newSessionDraftKey(profile.serverId + "\u0000" + profile.id);
    const tx = this.#database.transaction([PROFILE_STORE, DRAFT_STORE]), done = transactionDone(tx);
    const [saved, owner] = await Promise.all([
      requestResult<PersistedNewSessionLocalDraft | undefined>(tx.objectStore(DRAFT_STORE).get(key)),
      requestResult<ConnectionProfile | undefined>(tx.objectStore(PROFILE_STORE).get(profile.id))
    ]);
    await done;
    const row = saved?.pairedOutbox;
    if (!saved || !row?.token || !owner || row.profileId !== profile.id || row.owner !== extensionSettingsProfileKey(profile)
      || row.owner !== extensionSettingsProfileKey(owner)) return;
    const draft = restoreNewSessionLocalDraft(saved);
    if (!draft || draft.nativeStart.kind !== "fresh" || draft.contactsDialogue || draft.attachments.length !== saved.attachments.length
      || saved.browserComments.length || draft.extraDirectoryIds?.length || !newDraftSelectionMatches(draft, row)) return;
    return { row, draft };
  }

  async pendingNewComposerDraftCurrent(profile: ConnectionProfile, row: PendingPairedNewDraft): Promise<boolean> {
    const key = newSessionDraftKey(profile.serverId + "\u0000" + profile.id);
    const tx = this.#database.transaction([PROFILE_STORE, DRAFT_STORE]), done = transactionDone(tx);
    const [saved, owner] = await Promise.all([
      requestResult<PersistedNewSessionLocalDraft | undefined>(tx.objectStore(DRAFT_STORE).get(key)),
      requestResult<ConnectionProfile | undefined>(tx.objectStore(PROFILE_STORE).get(profile.id))
    ]);
    await done;
    return !!owner && row.profileId === profile.id && extensionSettingsProfileKey(owner) === row.owner
      && saved?.pairedOutbox?.token === row.token;
  }

  async pendingNewComposerClear(profile: ConnectionProfile): Promise<PendingPairedNewDraftClear | undefined> {
    const tx = this.#database.transaction([PROFILE_STORE, DRAFT_STORE]), done = transactionDone(tx);
    const [owner, row] = await Promise.all([requestResult<ConnectionProfile | undefined>(tx.objectStore(PROFILE_STORE).get(profile.id)),
      requestResult<PendingPairedNewDraftClear | undefined>(tx.objectStore(DRAFT_STORE).get(pairedNewComposerClearKey(profile)))]);
    await done;
    if (owner && row?.origin.owner === extensionSettingsProfileKey(owner) && row.origin.owner === extensionSettingsProfileKey(profile)) return row;
  }

  async finishNewComposerClear(profile: ConnectionProfile, operationId: string): Promise<void> {
    const key = pairedNewComposerClearKey(profile);
    const tx = this.#database.transaction(DRAFT_STORE, "readwrite"), done = transactionDone(tx), store = tx.objectStore(DRAFT_STORE);
    const row = await requestResult<PendingPairedNewDraftClear | undefined>(store.get(key));
    if (row?.operationId === operationId && row.origin.owner === extensionSettingsProfileKey(profile)) store.delete(key);
    await done;
  }

  async newComposerCheckpoint(profile: ConnectionProfile, next?: DraftCheckpoint, expected?: PendingPairedNewDraft) {
    const pin = extensionSettingsProfileKey(profile);
    const draftKey = newSessionDraftKey(profile.serverId + "\u0000" + profile.id), key = draftKey + "\u0000paired";
    const tx = this.#database.transaction([PROFILE_STORE, DRAFT_STORE], next ? "readwrite" : "readonly"), done = transactionDone(tx);
    const store = tx.objectStore(DRAFT_STORE);
    const [row, owner, saved] = await Promise.all([requestResult<{ pin: string; receipt: DraftCheckpoint } | undefined>(store.get(key)),
      requestResult<ConnectionProfile | undefined>(tx.objectStore(PROFILE_STORE).get(profile.id)),
      expected && requestResult<PersistedNewSessionLocalDraft | undefined>(store.get(draftKey))]);
    const current = owner && extensionSettingsProfileKey(owner) === pin;
    const samePairing = !row || row.pin === pin;
    if (expected && (!current || expected.owner !== pin || saved?.pairedOutbox?.token !== expected.token)) {
      await done;
      throw new LocalOnlyDraft("The pending new-task draft changed.");
    }
    if (current && samePairing && next) {
      const prior = row?.receipt;
      const record = shouldRecordDraftCheckpoint(prior, next);
      if (record) store.put({ pin, receipt: next }, key);
      // Another window can advance the checkpoint without rewriting the saved form.
      const settled = prior?.revision === next.revision && prior.digest === next.digest && prior.pending === undefined;
      if (saved && next.pending === undefined && (record || settled)) {
        const { pairedOutbox: _finished, ...retained } = saved;
        store.put(retained, draftKey);
      }
    }
    await done;
    if (!current) throw new Error("The original new-task profile is unavailable.");
    if (!samePairing) throw new LocalOnlyDraft("The new-task draft belongs to another pairing.");
    return row?.receipt;
  }

  async pairedDraftCheckpoint(profile: ConnectionProfile, id: string, generation: bigint, surface: SessionDraftSurface, next?: DraftCheckpoint) {
    const server = profile.serverId, pin = extensionSettingsProfileKey(profile);
    const key = sessionDraftKey(server, profile.id, id, surface) + "\u0000paired:" + generation + ":" + pin;
    const tx = this.#database.transaction([PROFILE_STORE, DRAFT_STORE], next ? "readwrite" : "readonly"), done = transactionDone(tx);
    const store = tx.objectStore(DRAFT_STORE);
    const [prior, retired, owner] = await Promise.all([
      requestResult<DraftCheckpoint | undefined>(store.get(key)),
      readDraftRetirement(store, server, profile.id, id), requestResult<ConnectionProfile | undefined>(tx.objectStore(PROFILE_STORE).get(profile.id))
    ]);
    const current = !!owner && extensionSettingsProfileKey(owner) === pin && !retired;
    if (next && current && shouldRecordDraftCheckpoint(prior, next)) store.put(next, key);
    await done;
    if (!current) throw new Error("The original task profile is unavailable.");
    return prior;
  }

  async saveDraft(serverId: string, profileId: string, sessionId: string, draft: ComposerDraft, surface: SessionDraftSurface = "application",
    paired?: PairedDraftTask & { owner: string }): Promise<void> {
    await this.writeDraft(serverId, profileId, sessionId, draft, undefined, surface, paired);
  }

  /** A closed capture target can receive an image without reopening the pane
   * or replacing an intervening write. Never create a new destination profile. */
  async appendDetachedScreenshot(profile: ConnectionProfile, destination: CaptureDestination, image: AttachmentDraft, current: () => boolean): Promise<boolean> {
    const { policy, address } = destination;
    if (!current() || !policy.images || image.file.type !== "image/png" || image.kind !== "image" || !image.id
      || policy.maximumBytes !== undefined && image.file.size > policy.maximumBytes) return false;
    const owner = extensionSettingsProfileKey(profile);
    const task = address.kind === "task" ? address.sessionId : undefined;
    const key = address.kind === "task" ? sessionDraftKey(profile.serverId, profile.id, address.sessionId, "application")
      : newSessionDraftKey([profile.serverId, profile.id, ...(address.contacts ? ["contacts"] : [])].join("\u0000"));
    const tx = this.#database.transaction([DRAFT_STORE, PROFILE_STORE], "readwrite");
    const store = tx.objectStore(DRAFT_STORE), done = transactionDone(tx);
    const [existing, stored, retired, pending] = await Promise.all([
      requestResult<unknown>(store.get(key)), requestResult<ConnectionProfile | undefined>(tx.objectStore(PROFILE_STORE).get(profile.id)),
      task ? readDraftRetirement(store, profile.serverId, profile.id, task) : undefined,
      task ? requestResult<PendingPairedDraft | undefined>(store.get("paired-outbox:" + key)) : undefined
    ]);
    if (!stored || extensionSettingsProfileKey(stored) !== owner || retired || !current()) { await done; return false; }
    const add = (value: PersistedComposerDraft | PersistedNewSessionLocalDraft) => {
      if (!Array.isArray(value.attachments) || !Array.isArray(value.browserComments) || value.attachments.some(saved => saved.id === image.id)
        || policy.maximumItems !== undefined && value.attachments.length + value.browserComments.length >= policy.maximumItems) return;
      return [...value.attachments, persistAttachment(image)];
    };
    let paired = false;
    if (address.kind === "task") {
      const row = currentDraftRecord(existing);
      const draft = row?.draft ?? persistComposerDraft({ text: "", mentions: [], attachments: [], deliveryMode: "prompt" });
      const attachments = add(draft), revision = (row?.revision ?? 0) + 1;
      if (!attachments || !Number.isSafeInteger(revision) || pending && (pending.owner !== owner || pending.id !== task
        || pending.revision !== row?.revision)) { await done; return false; }
      store.put({ revision, draft: { ...draft, attachments } }, key);
      if (pending) { store.put({ ...pending, revision }, "paired-outbox:" + key); paired = true; }
    } else {
      const restored = restoreNewSessionLocalDraft(existing);
      if (!restored || newCaptureAddress(restored).identity !== address.identity) { await done; return false; }
      const saved = existing as PersistedNewSessionLocalDraft, attachments = add(saved);
      if (!attachments || saved.attachments.length !== restored.attachments.length
        || saved.pairedOutbox && saved.pairedOutbox.owner !== owner) { await done; return false; }
      store.put({ ...saved, attachments, ...(saved.pairedOutbox && { pairedOutbox: { ...saved.pairedOutbox, token: randomUuid() } }) }, key);
      paired = !!saved.pairedOutbox;
    }
    await done;
    if (task) this.#draftProtectionChanged();
    if (paired) this.pairedDraftChanges.dispatchEvent(new Event("pending"));
    return true;
  }

  async saveDraftIfRevision(serverId: string, profileId: string, sessionId: string, draft: ComposerDraft, expectedRevision: number, surface: SessionDraftSurface = "application"): Promise<number | undefined> {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new Error("The task draft revision is invalid.");
    return this.writeDraft(serverId, profileId, sessionId, draft, expectedRevision, surface);
  }

  /** A terminal host deletion retires every window of this task, including windows that have never saved. */
  async discardDeletedSessionDrafts(serverId: string, profileId: string, sessionIds: readonly string[]): Promise<void> {
    if (!sessionIds.length) return;
    const transaction = this.#database.transaction(DRAFT_STORE, "readwrite");
    discardSessionDraftRows(transaction.objectStore(DRAFT_STORE), serverId, profileId, sessionIds);
    await transactionDone(transaction);
  }

  async readHistoryRewind(profile: ConnectionProfile, sessionId: string, backendId: string, targetId: string): Promise<PendingHistoryRewind | undefined> {
    const raw = await this.get<unknown>(DRAFT_STORE, historyRewindKey(profile, sessionId, backendId, targetId));
    if (raw === undefined) return undefined;
    const row = savedHistoryRewind(raw, sessionId);
    if (row.backendId !== backendId || row.targetId !== targetId) throw new Error("The original dialogue rewind belongs to another task.");
    return row;
  }

  /** A new request may dispatch only after the insert is committed. Never overwrite another window's receipt. */
  async claimHistoryRewind(profile: ConnectionProfile, input: PendingHistoryRewind): Promise<boolean> {
    const row = savedHistoryRewind(input, input.sessionId), key = historyRewindKey(profile, row.sessionId, row.backendId, row.targetId);
    const tx = this.#database.transaction(DRAFT_STORE, "readwrite"), done = transactionDone(tx), store = tx.objectStore(DRAFT_STORE);
    const [existing, retired] = await Promise.all([requestResult(store.get(key)), readDraftRetirement(store, profile.serverId, profile.id, row.sessionId)]);
    const claimed = existing === undefined && retired === undefined;
    if (claimed) store.add(row, key);
    await done;
    if (claimed) this.#draftProtectionChanged();
    return claimed;
  }

  async finishHistoryRewind(profile: ConnectionProfile, input: PendingHistoryRewind): Promise<void> {
    const row = savedHistoryRewind(input, input.sessionId), key = historyRewindKey(profile, row.sessionId, row.backendId, row.targetId);
    const tx = this.#database.transaction(DRAFT_STORE, "readwrite"), done = transactionDone(tx), store = tx.objectStore(DRAFT_STORE);
    const existing: unknown = await requestResult(store.get(key));
    if (existing !== undefined && JSON.stringify(savedHistoryRewind(existing, row.sessionId)) !== JSON.stringify(row)) {
      throw new Error("The original dialogue rewind has changed.");
    }
    if (existing !== undefined) store.delete(key);
    await done;
    if (existing !== undefined) this.#draftProtectionChanged();
  }

  async listTaskDeletions(profile: ConnectionProfile): Promise<readonly PendingTaskDeletion[]> {
    const prefix = taskDeletionPrefix(profile), tx = this.#database.transaction(DRAFT_STORE, "readonly"), done = transactionDone(tx);
    const rows: unknown[] = await requestResult(tx.objectStore(DRAFT_STORE).getAll(IDBKeyRange.bound(prefix, `${prefix}\uffff`)));
    await done;
    return rows.map(savedTaskDeletion);
  }

  async claimTaskDeletion(profile: ConnectionProfile, input: PendingTaskDeletion): Promise<PendingTaskDeletion> {
    const record = savedTaskDeletion(input), key = taskDeletionPrefix(profile) + JSON.stringify([record.kind, record.id]);
    const tx = this.#database.transaction(DRAFT_STORE, "readwrite"), done = transactionDone(tx), store = tx.objectStore(DRAFT_STORE);
    const previous: unknown = await requestResult(store.get(key));
    const claimed = previous === undefined ? record : savedTaskDeletion(previous);
    if (claimed.kind !== record.kind || claimed.id !== record.id) throw new Error("The original task deletion owner is invalid.");
    if (previous === undefined) store.add(record, key);
    await done;
    return claimed;
  }

  /** Retire the draft rows and the exact operation together, so a failed local commit can be recovered. */
  async finishTaskDeletion(profile: ConnectionProfile, input: PendingTaskDeletion, deletedIds: readonly string[]): Promise<void> {
    const record = savedTaskDeletion(input), key = taskDeletionPrefix(profile) + JSON.stringify([record.kind, record.id]);
    const tx = this.#database.transaction(DRAFT_STORE, "readwrite"), done = transactionDone(tx), store = tx.objectStore(DRAFT_STORE);
    const previous: unknown = await requestResult(store.get(key));
    if (previous !== undefined && JSON.stringify(savedTaskDeletion(previous)) === JSON.stringify(record)) {
      discardSessionDraftRows(store, profile.serverId, profile.id, deletedIds, profile);
      store.delete(key);
    }
    await done;
  }

  private async writeDraft(serverId: string, profileId: string, sessionId: string, draft: ComposerDraft, expectedRevision: number | undefined,
    surface: SessionDraftSurface, paired?: PairedDraftTask & { owner: string }): Promise<number | undefined> {
    const persisted = persistComposerDraft(draft);
    const key = sessionDraftKey(serverId, profileId, sessionId, surface);
    const transaction = this.#database.transaction([DRAFT_STORE, PROFILE_STORE], "readwrite");
    const store = transaction.objectStore(DRAFT_STORE), done = transactionDone(transaction);
    const [existing, retired, profile] = await Promise.all([requestResult(store.get(key)), readDraftRetirement(store, serverId, profileId, sessionId),
      paired && requestResult<ConnectionProfile | undefined>(transaction.objectStore(PROFILE_STORE).get(profileId))]);
    const revision = currentDraftRecord(existing)?.revision ?? 0;
    if (retired || expectedRevision !== undefined && expectedRevision !== revision) { await done; return undefined; }
    if (revision >= Number.MAX_SAFE_INTEGER) throw new Error("The task draft revision is exhausted.");
    store.put({ revision: revision + 1, draft: persisted }, key);
    if (surface === "application") {
      if (paired && profile?.serverId === serverId && extensionSettingsProfileKey(profile) === paired.owner) {
        store.put({ ...paired, id: sessionId, revision: revision + 1 } satisfies PendingPairedDraft, "paired-outbox:" + key);
      } else store.delete("paired-outbox:" + key);
    }
    await done;
    if (protectsTaskDraft(currentDraftRecord(existing)?.draft) !== protectsTaskDraft(persisted)) this.#draftProtectionChanged();
    if (paired && surface === "application") this.pairedDraftChanges.dispatchEvent(new Event("pending"));
    return revision + 1;
  }

  async readDraft(serverId: string, profileId: string, sessionId: string, surface: SessionDraftSurface = "application"): Promise<ComposerDraft | undefined> {
    return (await this.readDraftSnapshot(serverId, profileId, sessionId, surface)).draft;
  }

  async readDraftSnapshot(serverId: string, profileId: string, sessionId: string, surface: SessionDraftSurface = "application"): Promise<ComposerDraftSnapshot> {
    const record = currentDraftRecord(await this.get<unknown>(DRAFT_STORE, sessionDraftKey(serverId, profileId, sessionId, surface)));
    return record === undefined ? { revision: 0 } : { revision: record.revision, draft: restoreComposerDraft(record.draft) };
  }

  async readPendingMessageEdit(serverId: string, profileId: string, sessionId: string, surface: SessionDraftSurface): Promise<PendingMessageEdit | undefined> {
    const key = `message-edit-v1:${sessionDraftKey(serverId, profileId, sessionId, surface)}`;
    const edit = currentPendingMessageEdit(await this.get<unknown>(DRAFT_STORE, key));
    return edit === undefined ? undefined : { ...edit, draft: restoreComposerDraft(edit.draft) };
  }

  async listTaskInputs(profile: ConnectionProfile, id: string, surface: SessionDraftSurface): Promise<readonly PendingTaskInput[]> {
    const start = taskInputPrefix(profile, id, surface) + "\u0000";
    const tx = this.#database.transaction(DRAFT_STORE, "readonly"), done = transactionDone(tx);
    const rows = await requestResult<unknown[]>(tx.objectStore(DRAFT_STORE).getAll(IDBKeyRange.bound(start, start + "\uffff")));
    await done;
    return rows.map(row => storedTaskInput(row, id)!).sort((left, right) => right.position - left.position).map(row => row.record);
  }

  async readTaskInput(profile: ConnectionProfile, id: string, surface: SessionDraftSurface, operationId: string): Promise<PendingTaskInput | undefined> {
    const key = taskInputPrefix(profile, id, surface) + "\u0000" + operationId;
    return storedTaskInput(await this.get<unknown>(DRAFT_STORE, key), id)?.record;
  }

  async queueTaskInput(profile: ConnectionProfile, input: PendingTaskInput, draft: ComposerDraft, expectedRevision: number): Promise<number> {
    const record = validTaskInput(input), offline = record.offline;
    if (!offline || record.mutationDigest || draft.deliveryMode === "steer" || draft.replyQuote || draft.todoQuote) {
      throw new Error("The new offline input is invalid.");
    }
    const draftKey = sessionDraftKey(profile.serverId, profile.id, record.sessionId, offline.surface);
    const prefix = taskInputPrefix(profile, record.sessionId, offline.surface), key = prefix + "\u0000" + record.operationId;
    const ownerPrefix = taskInputProfilePrefix(profile), saved = persistComposerDraft(draft);
    const tx = this.#database.transaction([PROFILE_STORE, DRAFT_STORE], "readwrite"), done = transactionDone(tx);
    const store = tx.objectStore(DRAFT_STORE);
    const [owner, existing, current, previousPosition, retired, keys] = await Promise.all([
      requestResult<ConnectionProfile | undefined>(tx.objectStore(PROFILE_STORE).get(profile.id)),
      requestResult(store.get(key)), requestResult(store.get(draftKey)), requestResult(store.get(prefix)),
      readDraftRetirement(store, profile.serverId, profile.id, record.sessionId),
      requestResult<IDBValidKey[]>(store.getAllKeys(IDBKeyRange.bound(ownerPrefix, ownerPrefix + "\uffff")))
    ]);
    const priorRevision = currentDraftRecord(current)?.revision ?? 0;
    if (!owner || extensionSettingsProfileKey(owner) !== extensionSettingsProfileKey(profile) || retired || existing !== undefined
      || priorRevision !== expectedRevision) {
      await done;
      throw new Error("The original task draft changed before it could be queued.");
    }
    if (keys.filter(item => typeof item === "string" && /\u0000[0-9a-f-]{36}$/iu.test(item)).length >= 128) {
      await done;
      throw new Error("The input outbox is full. Resolve a retained input before adding another.");
    }
    const position = (previousPosition ?? 0) + 1, revision = priorRevision + 1;
    if (!Number.isSafeInteger(position) || position < 1 || !Number.isSafeInteger(revision)) {
      await done;
      throw new Error("The task draft revision is exhausted.");
    }
    store.put(position, prefix);
    store.add({ record, draft: saved, position, sourceRevision: revision }, key);
    store.put({ revision, draft: persistComposerDraft({ text: "", mentions: [], attachments: [], deliveryMode: draft.deliveryMode }) }, draftKey);
    store.delete("paired-outbox:" + draftKey);
    await done;
    this.offlineTaskInputChanges.dispatchEvent(new CustomEvent("change", { detail: record.sessionId }));
    return revision;
  }

  async listOfflineTaskInputs(profile: ConnectionProfile): Promise<readonly { record: PendingTaskInput; draft: ComposerDraft }[]> {
    const prefix = taskInputProfilePrefix(profile), tx = this.#database.transaction([PROFILE_STORE, DRAFT_STORE]), done = transactionDone(tx);
    const [owner, saved] = await Promise.all([
      requestResult<ConnectionProfile | undefined>(tx.objectStore(PROFILE_STORE).get(profile.id)),
      requestResult<unknown[]>(tx.objectStore(DRAFT_STORE).getAll(IDBKeyRange.bound(prefix, prefix + "\uffff")))
    ]);
    await done;
    if (!owner || extensionSettingsProfileKey(owner) !== extensionSettingsProfileKey(profile)) return [];
    const queued = saved.flatMap(value => {
      const input = value as { record?: PendingTaskInput } | undefined;
      if (!input?.record?.offline) return [];
      try {
        const row = storedTaskInput(value, input.record.sessionId)!;
        if (!validSessionDraftSurface(row.record.offline!.surface)) return [];
        return [{ ...row, draft: restoreComposerDraft(row.draft) }];
      } catch {
        return [];
      }
    });
    queued.sort((a, b) => a.record.offline!.enqueuedAt - b.record.offline!.enqueuedAt || a.position - b.position);
    return queued;
  }

  async stageTaskInput(profile: ConnectionProfile, surface: SessionDraftSurface, input: PendingTaskInput, draft: ComposerDraft, consumesComposer = false): Promise<boolean> {
    const record = validTaskInput(input);
    if (record.mutationDigest !== undefined) throw new Error("An input must be prepared before admission.");
    const prefix = taskInputPrefix(profile, record.sessionId, surface), key = prefix + "\u0000" + record.operationId, saved = persistComposerDraft(draft);
    const tx = this.#database.transaction(DRAFT_STORE, "readwrite"), done = transactionDone(tx), store = tx.objectStore(DRAFT_STORE);
    const [existing, previousPosition, retired, prior] = await Promise.all([requestResult(store.get(key)), requestResult(store.get(prefix)), readDraftRetirement(store, profile.serverId, profile.id, record.sessionId),
      consumesComposer ? requestResult(store.get(sessionDraftKey(profile.serverId, profile.id, record.sessionId, surface))) : undefined]);
    const staged = existing === undefined && !retired;
    if (staged) {
      const position = (previousPosition ?? 0) + 1;
      if (!Number.isSafeInteger(position) || position < 1) throw new Error("The task input position is invalid.");
      store.put(position, prefix);
      store.add({ record, draft: saved, position, ...(consumesComposer ? { sourceRevision: currentDraftRecord(prior)?.revision ?? 0 } : {}) }, key);
    }
    await done;
    if (staged) this.#draftProtectionChanged();
    return staged;
  }

  async markTaskInputIssued(profile: ConnectionProfile, surface: SessionDraftSurface, record: PendingTaskInput, digest: string): Promise<void> {
    const key = taskInputPrefix(profile, record.sessionId, surface) + "\u0000" + record.operationId, next = validTaskInput({ ...record, mutationDigest: digest });
    const tx = this.#database.transaction([PROFILE_STORE, DRAFT_STORE], "readwrite"), done = transactionDone(tx), store = tx.objectStore(DRAFT_STORE);
    const [value, owner, retired] = await Promise.all([requestResult(store.get(key)),
      record.offline && requestResult<ConnectionProfile | undefined>(tx.objectStore(PROFILE_STORE).get(profile.id)),
      record.offline && readDraftRetirement(store, profile.serverId, profile.id, record.sessionId)]);
    const saved = storedTaskInput(value, record.sessionId);
    if (saved?.record.operationId !== record.operationId || saved.record.generation !== record.generation
      || (record.offline ? saved.record.mutationDigest !== record.mutationDigest || record.mutationDigest !== undefined && record.mutationDigest !== digest
        : saved.record.mutationDigest !== undefined && saved.record.mutationDigest !== digest)
      || record.offline && (!owner || retired || extensionSettingsProfileKey(owner) !== extensionSettingsProfileKey(profile)
        || saved.record.offline?.sessionKey !== record.offline.sessionKey)) {
      await done;
      throw new Error("The original input preparation changed before admission.");
    }
    let updatedTeam = false;
    if (saved.record.mutationDigest === undefined) {
      // Only a manually submitted composer draft can replace the missing Lead
      // admission. Retain the request identity, never an assumption of success.
      if (!record.offline && surface !== "partner-window" && saved.sourceRevision !== undefined) {
        const ownerKey = extensionSettingsProfileKey(profile);
        const teamKey = "task-team\u0000" + ownerKey + "\u0000lead:" + record.sessionId;
        const [team, current] = await Promise.all([requestResult<unknown>(store.get(teamKey)),
          requestResult<ConnectionProfile | undefined>(tx.objectStore(PROFILE_STORE).get(profile.id))]);
        if (current && extensionSettingsProfileKey(current) === ownerKey && validTeamRecord(team) && team.kind === "run" && !team.accepted
          && team.sessionId === record.sessionId && team.generation === record.generation.toString()
          && saved.draft.text.normalize().replace(/\r\n?/gu, "\n").trim() === team.objective) {
          const revision = team.revision + 1;
          if (!Number.isSafeInteger(revision)) throw new Error("The team draft revision is exhausted.");
          store.put({ ...team, revision, leadInput: { operationId: record.operationId, mutationDigest: digest } } satisfies TeamRecord, teamKey);
          updatedTeam = true;
        }
      }
      store.put({ ...saved, record: next }, key);
    }
    await done;
    if (updatedTeam) this.#teamChanges.dispatchEvent(new Event("change"));
    if (record.offline) this.offlineTaskInputChanges.dispatchEvent(new CustomEvent("change", { detail: record.sessionId }));
  }

  async finishTaskInput(profile: ConnectionProfile, surface: SessionDraftSurface, record: PendingTaskInput, restore: boolean, accepted = false): Promise<TaskInputRecovery | undefined> {
    const key = taskInputPrefix(profile, record.sessionId, surface) + "\u0000" + record.operationId, draftKey = sessionDraftKey(profile.serverId, profile.id, record.sessionId, surface);
    const tx = this.#database.transaction([DRAFT_STORE, PROFILE_STORE], "readwrite"), done = transactionDone(tx), store = tx.objectStore(DRAFT_STORE);
    const saved = storedTaskInput(await requestResult(store.get(key)), record.sessionId);
    let restored: TaskInputRecovery | undefined;
    let pairedClearPending = false;
    if (saved?.record.operationId === record.operationId && saved.record.generation === record.generation && saved.record.mutationDigest === record.mutationDigest) {
      if (restore) {
        const previous = currentDraftRecord(await requestResult(store.get(draftKey))), revision = (previous?.revision ?? 0) + 1;
        if (!Number.isSafeInteger(revision)) throw new Error("The task draft revision is exhausted.");
        const input = restoreComposerDraft(saved.draft);
        const draft = previous && previous.revision !== saved.sourceRevision ? mergeRejectedComposerDraft(input, restoreComposerDraft(previous.draft)) : input;
        store.put({ revision, draft: persistComposerDraft(draft) }, draftKey);
        restored = { input, draft, revision };
      } else if (accepted && record.mutationDigest && saved.pairedNewDraftClear?.origin.owner === extensionSettingsProfileKey(profile)) {
        const clear = saved.pairedNewDraftClear, clearKey = pairedNewComposerClearKey(profile);
        const [owner, prior] = await Promise.all([requestResult<ConnectionProfile | undefined>(tx.objectStore(PROFILE_STORE).get(profile.id)),
          requestResult<PendingPairedNewDraftClear | undefined>(store.get(clearKey))]);
        if (owner && clear.origin.owner === extensionSettingsProfileKey(owner)
          && (!prior || prior.origin.owner !== clear.origin.owner || BigInt(prior.base.revision) <= BigInt(clear.base.revision))) {
          store.put({ ...clear, operationId: record.operationId } satisfies PendingPairedNewDraftClear, clearKey);
          pairedClearPending = true;
        }
      }
      store.delete(key);
    }
    await done;
    if (saved) this.#draftProtectionChanged();
    if (pairedClearPending) this.pairedDraftChanges.dispatchEvent(new Event("pending"));
    if (record.offline && saved?.record.mutationDigest === record.mutationDigest) {
      this.offlineTaskInputChanges.dispatchEvent(new CustomEvent("change", { detail: record.sessionId }));
    }
    return restored;
  }

  async stagePendingMessageEdit(serverId: string, profileId: string, sessionId: string, surface: SessionDraftSurface,
    edit: PendingMessageEdit, expectedDraftRevision: number): Promise<boolean> {
    const record = currentPendingMessageEdit({ ...edit, draft: persistComposerDraft(edit.draft) });
    const draftKey = sessionDraftKey(serverId, profileId, sessionId, surface);
    const key = `message-edit-v1:${draftKey}`;
    const transaction = this.#database.transaction(DRAFT_STORE, "readwrite");
    const store = transaction.objectStore(DRAFT_STORE);
    const done = transactionDone(transaction);
    const [pending, draft, retired] = await Promise.all([requestResult(store.get(key)), requestResult(store.get(draftKey)),
      readDraftRetirement(store, serverId, profileId, sessionId)]);
    const staged = !retired && pending === undefined && (currentDraftRecord(draft)?.revision ?? 0) === expectedDraftRevision;
    if (staged) store.add(record, key);
    await done;
    if (staged) this.#draftProtectionChanged();
    return staged;
  }

  async finishPendingMessageEdit(serverId: string, profileId: string, sessionId: string, surface: SessionDraftSurface,
    operationId: string, recover: boolean): Promise<{ readonly input: ComposerDraft; readonly draft: ComposerDraft; readonly revision: number } | undefined> {
    const draftKey = sessionDraftKey(serverId, profileId, sessionId, surface);
    const key = `message-edit-v1:${draftKey}`;
    const transaction = this.#database.transaction(DRAFT_STORE, "readwrite");
    const store = transaction.objectStore(DRAFT_STORE);
    const done = transactionDone(transaction);
    const edit = currentPendingMessageEdit(await requestResult(store.get(key)));
    let restored: { input: ComposerDraft; draft: ComposerDraft; revision: number } | undefined;
    if (edit?.operationId === operationId) {
      if (recover) {
        const prior = currentDraftRecord(await requestResult(store.get(draftKey)));
        const input = restoreComposerDraft(edit.draft);
        const draft = mergeRejectedComposerDraft(input, prior === undefined ? undefined : restoreComposerDraft(prior.draft));
        const revision = (prior?.revision ?? 0) + 1;
        if (!Number.isSafeInteger(revision)) throw new Error("The task draft revision is exhausted.");
        store.put({ revision, draft: persistComposerDraft(draft) }, draftKey);
        restored = { input, draft, revision };
      }
      store.delete(key);
    }
    await done;
    this.#draftProtectionChanged();
    return restored;
  }

  async readPendingSideChat(serverId: string, profileId: string, sourceSessionId: string, surface: SessionDraftSurface = "application"): Promise<PendingSideChatDraft | undefined> {
    const raw = await this.get<unknown>(DRAFT_STORE, pendingSideChatKey(serverId, profileId, sourceSessionId, surface));
    if (raw === undefined) return undefined;
    const value = normalizePendingSideChatDraft(raw);
    if (!value || value.sourceSessionId !== sourceSessionId) throw new Error("The saved Side Chat draft owner is invalid.");
    return value;
  }

  async compareAndSetPendingSideChat(serverId: string, profileId: string, sourceSessionId: string,
    expected: PendingSideChatDraft | undefined, next: PendingSideChatDraft | undefined, surface: SessionDraftSurface = "application"): Promise<boolean> {
    const before = expected === undefined ? undefined : normalizePendingSideChatDraft(expected), after = next === undefined ? undefined : normalizePendingSideChatDraft(next);
    if (expected !== undefined && (!before || before.sourceSessionId !== sourceSessionId)
      || next !== undefined && (!after || after.sourceSessionId !== sourceSessionId)) throw new Error("The Side Chat recovery identity is invalid.");
    const transaction = this.#database.transaction(DRAFT_STORE, "readwrite"), store = transaction.objectStore(DRAFT_STORE);
    const done = transactionDone(transaction), key = pendingSideChatKey(serverId, profileId, sourceSessionId, surface);
    const raw = await requestResult<unknown>(store.get(key));
    const current = raw === undefined ? undefined : normalizePendingSideChatDraft(raw);
    if (raw !== undefined && current === undefined) throw new Error("The saved Side Chat recovery is invalid.");
    if (JSON.stringify(current) !== JSON.stringify(before)) { await done; return false; }
    if (after === undefined) store.delete(key); else store.put(after, key);
    await done; this.#draftProtectionChanged(); return true;
  }

  /** The exact pending receipt and child draft are adopted in one local transaction. */
  async adoptPendingSideChat(serverId: string, profileId: string, expected: PendingSideChatDraft, childSessionId: string,
    sourceSurface: SessionDraftSurface = "application", childSurface: SessionDraftSurface = "application", appendToExisting = false,
    isCurrent: () => boolean = () => true): Promise<"adopted" | "existing" | "stale"> {
    const record = normalizePendingSideChatDraft(expected);
    if (!record || childSessionId === record.sourceSessionId) throw new Error("The Side Chat child identity is invalid.");
    const pendingKey = pendingSideChatKey(serverId, profileId, record.sourceSessionId, sourceSurface), childKey = sessionDraftKey(serverId, profileId, childSessionId, childSurface);
    const transaction = this.#database.transaction(DRAFT_STORE, "readwrite"), store = transaction.objectStore(DRAFT_STORE), done = transactionDone(transaction);
    const current = normalizePendingSideChatDraft(await requestResult<unknown>(store.get(pendingKey)));
    if (JSON.stringify(current) !== JSON.stringify(record)) { await done; return "stale"; }
    const [childValue, retired] = await Promise.all([requestResult<unknown>(store.get(childKey)), readDraftRetirement(store, serverId, profileId, childSessionId)]);
    const child = currentDraftRecord(childValue);
    if (!isCurrent()) { await done; return "stale"; }
    if (retired) { store.delete(pendingKey); await done; return "stale"; }
    if (child && !appendToExisting && record.quote !== undefined) { await done; return "existing"; }
    if (record.quote !== undefined) {
      const previous = child?.draft, editorDocument = appendQuoteToComposerDocument(previous?.editorDocument ?? normalizeComposerDocument(undefined, previous?.text), record.quote);
      const revision = child?.revision ?? 0;
      if (revision >= Number.MAX_SAFE_INTEGER) throw new Error("The child draft revision is exhausted.");
      store.put({ revision: revision + 1, draft: { ...(previous ?? { deliveryMode: "prompt", attachments: [], browserComments: [], mentions: [] }),
        text: composerDocumentPlainText(editorDocument), editorDocument } }, childKey);
    }
    store.delete(pendingKey); await done; this.#draftProtectionChanged(); return "adopted";
  }

  async readPendingMessageFork(serverId: string, profileId: string, sessionId: string, eventId: string, surface: SessionDraftSurface): Promise<PendingMessageFork | undefined> {
    return readMessageFork(await this.get<unknown>(DRAFT_STORE, messageForkKey(serverId, profileId, sessionId, eventId, surface)), sessionId, eventId);
  }

  async stageMessageFork(serverId: string, profileId: string, record: PendingMessageFork, surface: SessionDraftSurface): Promise<PendingMessageFork> {
    const { sourceSessionId, eventId } = record;
    const key = messageForkKey(serverId, profileId, sourceSessionId, eventId, surface);
    const next = readMessageFork(record, sourceSessionId, eventId)!;
    const transaction = this.#database.transaction(DRAFT_STORE, "readwrite"), store = transaction.objectStore(DRAFT_STORE);
    const done = transactionDone(transaction);
    const previous = readMessageFork(await requestResult<unknown>(store.get(key)), sourceSessionId, eventId);
    if (previous === undefined) store.put(next, key);
    await done;
    if (previous === undefined) this.#draftProtectionChanged();
    return previous ?? next;
  }

  /** Settle the original local receipt and the child's initial draft together. */
  async finishMessageFork(serverId: string, profileId: string, record: PendingMessageFork, sourceSurface: SessionDraftSurface,
    isCurrent: () => boolean, child?: { readonly sessionId: string; readonly surface: SessionDraftSurface }): Promise<boolean> {
    if (child?.sessionId === record.sourceSessionId) throw new Error("The message fork child identity is invalid.");
    const key = messageForkKey(serverId, profileId, record.sourceSessionId, record.eventId, sourceSurface);
    const childKey = child === undefined || record.draft === undefined ? undefined : sessionDraftKey(serverId, profileId, child.sessionId, child.surface);
    const transaction = this.#database.transaction(DRAFT_STORE, "readwrite"), store = transaction.objectStore(DRAFT_STORE);
    const done = transactionDone(transaction);
    const current = readMessageFork(await requestResult<unknown>(store.get(key)), record.sourceSessionId, record.eventId);
    if (current?.operationId !== record.operationId || JSON.stringify(current) !== JSON.stringify(record) || !isCurrent()) { await done; return false; }
    if (childKey !== undefined && current.draft !== undefined && child !== undefined) {
      const [previous, retired] = await Promise.all([requestResult<unknown>(store.get(childKey)), readDraftRetirement(store, serverId, profileId, child.sessionId)]);
      if (!isCurrent()) { await done; return false; }
      if (retired) { store.delete(key); await done; return false; }
      if (currentDraftRecord(previous) === undefined) store.put({ revision: 1, draft: persistComposerDraft({
        text: current.draft.text, editorDocument: current.draft.editorDocument, deliveryMode: "prompt", attachments: [], mentions: []
      }) }, childKey);
    }
    store.delete(key);
    await done;
    this.#draftProtectionChanged();
    return true;
  }

  async saveNewSessionDraft(scope: string, draft: NewSessionLocalDraft, paired?: PairedNewDraftOrigin): Promise<void> {
    const normalized = normalizeNewSessionLocalDraft(draft);
    if (normalized === undefined) throw new Error("The new-task draft is invalid.");
    const key = newSessionDraftKey(scope), value = persistNewSessionLocalDraft(normalized);
    if (!paired || normalized.team || normalized.nativeStart.kind !== "fresh" || normalized.contactsDialogue || normalized.builtinSkillIntent || normalized.extensionCommand
      || normalized.extraDirectoryIds?.length || draft.browserComments?.length || draft.attachments.length !== normalized.attachments.length
      || !newDraftSelectionMatches(normalized, paired)) return this.put(DRAFT_STORE, key, value);
    const tx = this.#database.transaction([PROFILE_STORE, DRAFT_STORE], "readwrite"), done = transactionDone(tx);
    const store = tx.objectStore(DRAFT_STORE);
    const [previous, owner] = await Promise.all([
      requestResult<PersistedNewSessionLocalDraft | undefined>(store.get(key)),
      requestResult<ConnectionProfile | undefined>(tx.objectStore(PROFILE_STORE).get(paired.profileId))
    ]);
    if (!owner || paired.owner !== extensionSettingsProfileKey(owner) || scope !== owner.serverId + "\u0000" + owner.id) {
      await done;
      throw new Error("The original new-task profile is unavailable.");
    }
    // Hydrating an old unmarked form or changing only its model is not a new edit.
    const prior = restoreNewSessionLocalDraft(previous);
    const edited = prior ? prior.text !== normalized.text || JSON.stringify(prior.editorDocument) !== JSON.stringify(normalized.editorDocument)
      || !sameAttachmentList(prior.attachments, normalized.attachments) : !!normalized.text || normalized.attachments.length > 0;
    const pending = previous?.pairedOutbox;
    const retain = pending && pending.owner === paired.owner && pending.backendId === paired.backendId && pending.backendGeneration === paired.backendGeneration
      && pending.target?.id === paired.target?.id && pending.target?.workspaceId === paired.target?.workspaceId
      && pending.target?.revision === paired.target?.revision;
    // Empty saved input is an explicit clear. Removing the form itself retires its embedded token.
    const pairedOutbox = edited || retain ? { ...paired, token: randomUuid() } : undefined;
    store.put(pairedOutbox ? { ...value, pairedOutbox } : value, key);
    await done;
    if (pairedOutbox) this.pairedDraftChanges.dispatchEvent(new Event("pending"));
  }

  async readNewSessionDraft(scope: string): Promise<NewSessionLocalDraft | undefined> {
    return restoreNewSessionLocalDraft(await this.get<unknown>(DRAFT_STORE, newSessionDraftKey(scope)));
  }

  async queueTaskCreation(profile: ConnectionProfile, record: QueuedTaskCreation, form: NewSessionLocalDraft, lastSaved?: NewSessionLocalDraft): Promise<void> {
    const source = normalizeNewSessionLocalDraft(form);
    const selectionMatches = record.dialogueTargetOperationId ? source?.selection.kind === "dialogue" && source.selection.backendId === record.backendId
      && record.draft.targetId === "" && record.draft.expectedTargetRevision === undefined && !record.draft.worktree
      : source?.selection.kind === "target" && source.selection.targetId === record.draft.targetId
        && record.draft.expectedTargetRevision !== undefined && record.draft.expectedTargetRevision > 0n;
    const linked = source?.worktree?.linked;
    const scopeMatches = !record.draft.worktree || (source?.worktree?.onDemand === true) === (record.draft.worktree.onDemand === true)
      && sameSparseProfile(source?.worktree?.sparseProfile, record.draft.worktree.sparseProfile);
    const linkedMatches = !record.linkedWorktree || !!linked && !record.dialogueTargetOperationId && !record.draft.worktree
      && linked.worktreeKey === record.linkedWorktree.worktreeKey && linked.branch === record.linkedWorktree.branch;
    if (!source || !newTaskFormHasInput(source) || source.attachments.length !== form.attachments.length
      || source.nativeStart.kind !== "fresh" || source.contactsDialogue || source.builtinSkillIntent || source.extensionCommand || source.preparation?.adoptOperationId
      || record.draft.worktree?.name !== undefined || record.worktreeNaming && (record.worktreeNaming.phase !== "requested"
        || !record.draft.worktree || !source.worktree?.enabled || linked || !source.text.trim())
      || !selectionMatches || !linkedMatches || !scopeMatches || record.draft.nativeStart.kind !== "fresh" || record.revision !== 1
      || record.mutation || record.cancelRequested || record.failure || record.destination || record.destinationStarted) throw new Error("This new-task draft cannot be queued offline.");
    const prefix = taskCreationProfilePrefix(profile), key = prefix + record.operationId;
    const draftKey = newSessionDraftKey(`${profile.serverId}\u0000${profile.id}`);
    const tx = this.#database.transaction([PROFILE_STORE, DRAFT_STORE], "readwrite"), done = transactionDone(tx), store = tx.objectStore(DRAFT_STORE);
    const [owner, storedForm, existing, count] = await Promise.all([
      requestResult<ConnectionProfile | undefined>(tx.objectStore(PROFILE_STORE).get(profile.id)), requestResult(store.get(draftKey)),
      requestResult(store.get(key)), requestResult(store.count(IDBKeyRange.bound(prefix, prefix + "\uffff")))
    ]);
    const previous = restoreNewSessionLocalDraft(storedForm), known = normalizeNewSessionLocalDraft(lastSaved);
    const sameEditor = !!previous && (sameNewSessionLocalDraft(previous, source) || !!known && sameNewSessionLocalDraft(previous, known));
    if (!owner || extensionSettingsProfileKey(owner) !== extensionSettingsProfileKey(profile) || existing !== undefined
      || source.preparation && (!sameEditor || previous?.preparation?.draftId !== source.preparation.draftId)) {
      await done;
      throw new Error("The original new-task editor or paired node changed before it could be queued.");
    }
    if (count >= 32) { await done; throw new Error("The new-task outbox is full. Resolve a retained task before starting another."); }
    const stored: StoredTaskCreation = { record, form: persistNewSessionLocalDraft(source) };
    store.add(stored, key);
    if (!previous || sameEditor) {
      store.put(persistNewSessionLocalDraft({ ...source, preparation: undefined, text: "", editorDocument: emptyComposerDocument(),
        mentions: [], inlineMentionRanges: [], attachments: [], browserComments: [], extraDirectoryIds: [], voiceDictation: undefined }), draftKey);
    }
    await done;
    this.queuedTaskCreationChanges.dispatchEvent(new Event("change"));
  }

  async listQueuedTaskCreations(profile: ConnectionProfile): Promise<readonly { record: QueuedTaskCreation; form: NewSessionLocalDraft }[]> {
    const prefix = taskCreationProfilePrefix(profile), tx = this.#database.transaction([PROFILE_STORE, DRAFT_STORE]), done = transactionDone(tx);
    const [owner, rows] = await Promise.all([
      requestResult<ConnectionProfile | undefined>(tx.objectStore(PROFILE_STORE).get(profile.id)),
      requestResult<StoredTaskCreation[]>(tx.objectStore(DRAFT_STORE).getAll(IDBKeyRange.bound(prefix, prefix + "\uffff")))
    ]);
    await done;
    if (!owner || extensionSettingsProfileKey(owner) !== extensionSettingsProfileKey(profile)) return [];
    return rows.flatMap(({ record, form }) => {
      const restored = restoreNewSessionLocalDraft(form);
      return restored && record ? [{ record, form: restored }] : [];
    }).sort((a, b) => a.record.enqueuedAt - b.record.enqueuedAt);
  }

  async updateQueuedTaskCreation(profile: ConnectionProfile, record: QueuedTaskCreation | string,
    patch: Partial<Pick<QueuedTaskCreation, "preparation" | "mutation" | "failure" | "destination" | "destinationStarted" | "worktreeNaming">> | "cancel"
  ): Promise<QueuedTaskCreation | undefined> {
    const key = taskCreationProfilePrefix(profile) + (typeof record === "string" ? record : record.operationId);
    const tx = this.#database.transaction([PROFILE_STORE, DRAFT_STORE], "readwrite"), done = transactionDone(tx), store = tx.objectStore(DRAFT_STORE);
    const [owner, saved] = await Promise.all([requestResult<ConnectionProfile | undefined>(tx.objectStore(PROFILE_STORE).get(profile.id)),
      requestResult<StoredTaskCreation | undefined>(store.get(key))]);
    const prior = saved?.record;
    if (!owner || extensionSettingsProfileKey(owner) !== extensionSettingsProfileKey(profile) || !prior || prior.failure
      || (typeof record === "string" ? patch !== "cancel" || !canCancelQueuedTaskCreation(prior) : prior.revision !== record.revision)) { await done; return; }
    const next = { ...prior, ...(patch === "cancel" ? prior.mutation ? { cancelRequested: true } : { failure: "cancelled" as const } : patch), revision: prior.revision + 1 };
    store.put({ ...saved, record: next }, key);
    await done;
    this.queuedTaskCreationChanges.dispatchEvent(new Event("change"));
    return next;
  }

  async restoreQueuedTaskCreation(profile: ConnectionProfile, operationId: string): Promise<void> {
    const key = taskCreationProfilePrefix(profile) + operationId, draftKey = newSessionDraftKey(`${profile.serverId}\u0000${profile.id}`);
    const tx = this.#database.transaction([PROFILE_STORE, DRAFT_STORE], "readwrite"), done = transactionDone(tx), store = tx.objectStore(DRAFT_STORE);
    const [owner, saved, previous] = await Promise.all([requestResult<ConnectionProfile | undefined>(tx.objectStore(PROFILE_STORE).get(profile.id)),
      requestResult<StoredTaskCreation | undefined>(store.get(key)), requestResult(store.get(draftKey))]);
    if (!owner || !saved?.record.failure || extensionSettingsProfileKey(owner) !== extensionSettingsProfileKey(profile)) {
      await done;
      throw new Error("The queued task is no longer available for editing.");
    }
    const current = restoreNewSessionLocalDraft(previous);
    if (current && (newTaskFormHasInput(current) || current.preparation || current.contactsDialogue)) {
      await done;
      throw new Error("Finish the current new-task draft before restoring this one.");
    }
    const retained = saved.record.preparation;
    const preparation = retained?.adoptOperationId === operationId ? { ...retained, adoptOperationId: undefined } : retained;
    store.put({ ...saved.form, preparation, pairedOutbox: undefined }, draftKey);
    store.delete(key);
    await done;
    this.queuedTaskCreationChanges.dispatchEvent(new Event("change"));
  }

  async finishQueuedTaskCreation(profile: ConnectionProfile, creation: QueuedTaskCreation, firstInput: PendingTaskInput): Promise<boolean> {
    const input = validTaskInput(firstInput), queued = taskCreationProfilePrefix(profile) + creation.operationId;
    const prefix = taskInputPrefix(profile, input.sessionId, "application"), key = prefix + "\u0000" + input.operationId;
    const ownerPrefix = taskInputProfilePrefix(profile);
    const tx = this.#database.transaction([PROFILE_STORE, DRAFT_STORE], "readwrite"), done = transactionDone(tx), store = tx.objectStore(DRAFT_STORE);
    const [owner, saved, existing, previousPosition, retired, keys] = await Promise.all([
      requestResult<ConnectionProfile | undefined>(tx.objectStore(PROFILE_STORE).get(profile.id)), requestResult<StoredTaskCreation | undefined>(store.get(queued)),
      requestResult(store.get(key)), requestResult(store.get(prefix)), readDraftRetirement(store, profile.serverId, profile.id, input.sessionId),
      requestResult<IDBValidKey[]>(store.getAllKeys(IDBKeyRange.bound(ownerPrefix, ownerPrefix + "\uffff")))
    ]);
    if (!owner || extensionSettingsProfileKey(owner) !== extensionSettingsProfileKey(profile) || saved?.record.revision !== creation.revision
      || !saved.record.mutation || saved.record.cancelRequested || saved.record.failure || saved.record.firstInputOperationId !== input.operationId
      || input.offline?.surface !== "application" || retired || existing !== undefined
      || keys.filter(item => typeof item === "string" && /\u0000[0-9a-f-]{36}$/iu.test(item)).length >= 128) { await done; return false; }
    const form = restoreNewSessionLocalDraft(saved.form), position = (previousPosition ?? 0) + 1;
    if (!form || !Number.isSafeInteger(position) || position < 1) { await done; return false; }
    store.put(position, prefix);
    store.add({ record: input, draft: persistComposerDraft({ ...form, deliveryMode: "prompt" }), position,
      pairedNewDraftClear: saved.record.pairedNewDraftClear }, key);
    store.delete(queued);
    await done;
    this.queuedTaskCreationChanges.dispatchEvent(new Event("change"));
    this.offlineTaskInputChanges.dispatchEvent(new CustomEvent("change", { detail: input.sessionId }));
    return true;
  }

  async readRecentProjects(scope: string, retired?: (entry: RecentProject) => boolean): Promise<readonly RecentProject[]> {
    const key = recentProjectsKey(scope);
    if (!retired) return normalizeRecentProjects(await this.get<unknown>(DRAFT_STORE, key));
    const transaction = this.#database.transaction(DRAFT_STORE, "readwrite"), store = transaction.objectStore(DRAFT_STORE);
    const previous = normalizeRecentProjects(await requestResult<unknown>(store.get(key)));
    const current = previous.filter(entry => !retired(entry));
    if (current.length !== previous.length) store.put(current, key);
    await transactionDone(transaction);
    if (current.length !== previous.length) publishRecentProjectsChange(scope);
    return current;
  }

  /** Read-modify-write under one transaction so separate windows cannot lose a recent selection. */
  async recordRecentProject(scope: string, entry: RecentProject): Promise<readonly RecentProject[]> {
    const transaction = this.#database.transaction(DRAFT_STORE, "readwrite");
    const store = transaction.objectStore(DRAFT_STORE);
    const key = recentProjectsKey(scope);
    const current = normalizeRecentProjects(await requestResult<unknown>(store.get(key)));
    const next = withRecentProject(current, entry);
    store.put(next, key);
    await transactionDone(transaction);
    publishRecentProjectsChange(scope);
    return next;
  }

  async removeRecentProject(scope: string, entry: RecentProject): Promise<readonly RecentProject[]> {
    const transaction = this.#database.transaction(DRAFT_STORE, "readwrite");
    const store = transaction.objectStore(DRAFT_STORE);
    const key = recentProjectsKey(scope);
    const current = normalizeRecentProjects(await requestResult<unknown>(store.get(key)));
    const next = withoutRecentProject(current, entry);
    store.put(next, key);
    await transactionDone(transaction);
    publishRecentProjectsChange(scope);
    return next;
  }

  async savePendingExtensionUse(scope: string, value: PendingExtensionUseView): Promise<void> {
    const normalized = normalizePendingExtensionUse(value);
    if (normalized === undefined) throw new Error("The Extension use handoff is invalid.");
    await this.put(DRAFT_STORE, pendingExtensionUseKey(scope), normalized);
  }

  async readPendingExtensionUse(scope: string): Promise<PendingExtensionUseView | undefined> {
    return normalizePendingExtensionUse(await this.get<unknown>(DRAFT_STORE, pendingExtensionUseKey(scope)));
  }

  async clearPendingExtensionUse(scope: string): Promise<void> {
    const transaction = this.#database.transaction(DRAFT_STORE, "readwrite");
    transaction.objectStore(DRAFT_STORE).delete(pendingExtensionUseKey(scope));
    await transactionDone(transaction);
  }

  async savePendingExtensionSuggestion(scope: string, value: PendingExtensionSuggestionView): Promise<void> {
    const normalized = normalizePendingExtensionSuggestion(value);
    if (normalized === undefined) throw new Error("The Extension suggestion handoff is invalid.");
    await this.put(DRAFT_STORE, pendingExtensionSuggestionKey(scope), persistPendingExtensionSuggestion(normalized));
  }

  async readPendingExtensionSuggestion(scope: string, nonce?: string): Promise<PendingExtensionSuggestionView | undefined> {
    const key = pendingExtensionSuggestionKey(scope);
    if (nonce === undefined) {
      return restorePendingExtensionSuggestion(await this.get<unknown>(DRAFT_STORE, key));
    }
    const transaction = this.#database.transaction(DRAFT_STORE, "readwrite");
    const store = transaction.objectStore(DRAFT_STORE);
    const raw = await requestResult<unknown>(store.get(key));
    const current = restorePendingExtensionSuggestion(raw);
    if (current === undefined && rawPendingExtensionSuggestionNonce(raw) === nonce) store.delete(key);
    await transactionDone(transaction);
    return current?.nonce === nonce ? current : undefined;
  }

  async compareAndSetPendingExtensionSuggestion(
    scope: string,
    expected: PendingExtensionSuggestionView,
    next?: PendingExtensionSuggestionView
  ): Promise<boolean> {
    const normalizedExpected = normalizePendingExtensionSuggestion(expected);
    const normalizedNext = next === undefined ? undefined : normalizePendingExtensionSuggestion(next);
    if (normalizedExpected === undefined || next !== undefined && normalizedNext === undefined) {
      throw new Error("The Extension suggestion handoff is invalid.");
    }
    if (normalizedNext !== undefined && normalizedNext.nonce !== normalizedExpected.nonce) {
      throw new Error("An Extension suggestion handoff cannot change its nonce.");
    }
    const transaction = this.#database.transaction(DRAFT_STORE, "readwrite");
    const store = transaction.objectStore(DRAFT_STORE);
    const key = pendingExtensionSuggestionKey(scope);
    const raw = await requestResult<unknown>(store.get(key));
    const current = restorePendingExtensionSuggestion(raw);
    if (current === undefined || !samePendingExtensionSuggestionState(current, normalizedExpected)) {
      if (current === undefined && rawPendingExtensionSuggestionNonce(raw) === normalizedExpected.nonce) store.delete(key);
      await transactionDone(transaction);
      return false;
    }
    if (normalizedNext === undefined) store.delete(key);
    else store.put(persistPendingExtensionSuggestion(normalizedNext), key);
    await transactionDone(transaction);
    return true;
  }

  /** Atomically takes one ready handoff. A matching invalid/stale nonce is
   * deleted; unrelated newer handoffs are left untouched. */
  async consumePendingExtensionSuggestion(
    scope: string,
    nonce: string,
    contextKey: string
  ): Promise<PendingExtensionSuggestionView | undefined> {
    const transaction = this.#database.transaction(DRAFT_STORE, "readwrite");
    const store = transaction.objectStore(DRAFT_STORE);
    const key = pendingExtensionSuggestionKey(scope);
    const raw = await requestResult<unknown>(store.get(key));
    const current = restorePendingExtensionSuggestion(raw);
    const rawNonce = rawPendingExtensionSuggestionNonce(raw);
    if (current?.nonce === nonce || current === undefined && rawNonce === nonce) store.delete(key);
    await transactionDone(transaction);
    return current?.nonce === nonce && current.phase === "ready" && current.contextKey === contextKey
      ? current
      : undefined;
  }

  async readExtensionSuggestionHistory(scope: string): Promise<ExtensionSuggestionHistory> {
    return extensionSuggestionHistory(await this.get<unknown>(DRAFT_STORE, recentExtensionSuggestionsKey(scope)));
  }

  async recordExtensionSuggestionUse(scope: string, extensionId: string, pendingAddedAt?: number): Promise<void> {
    if (!validExtensionId(extensionId)) throw new Error("A valid Extension identity is required.");
    const transaction = this.#database.transaction(DRAFT_STORE, "readwrite");
    const store = transaction.objectStore(DRAFT_STORE);
    const key = recentExtensionSuggestionsKey(scope);
    const current = extensionSuggestionHistory(await requestResult<unknown>(store.get(key)));
    const usedInstallations = { ...current.usedInstallations };
    if (pendingAddedAt !== undefined && Number.isSafeInteger(pendingAddedAt) && pendingAddedAt >= 0) {
      usedInstallations[extensionId] = Math.max(pendingAddedAt, usedInstallations[extensionId] ?? 0);
    }
    store.put({ recentIds: [extensionId, ...current.recentIds.filter(id => id !== extensionId)].slice(0, 5), usedInstallations }, key);
    await transactionDone(transaction);
  }

  async clearNewSessionDraft(scope: string): Promise<void> {
    const transaction = this.#database.transaction(DRAFT_STORE, "readwrite");
    transaction.objectStore(DRAFT_STORE).delete(newSessionDraftKey(scope));
    transaction.objectStore(DRAFT_STORE).delete(pendingExtensionUseKey(scope));
    await transactionDone(transaction);
  }

  async savePreferences(value: UiPreferences): Promise<void> {
    await this.mutatePreferences(() => value);
  }

  async readRendererSettings(section: RendererSection, check: () => void, ownerId?: string): Promise<RendererSnapshot> {
    return (await this.#readRendererState(section, check, ownerId)).snapshot;
  }

  readPluginAppearance(check: () => void) {
    return this.#readRendererState("appearance", check);
  }

  async #readRendererState(section: RendererSection, check: () => void, ownerId?: string) {
    check();
    const store = this.#database.transaction(PREFERENCE_STORE).objectStore(PREFERENCE_STORE);
    const [stored, revision] = await Promise.all([requestResult(store.get("ui")), requestResult(store.get(rendererRevisionKey(section)))]);
    check();
    const current = readableSetupPreferences(stored);
    return { snapshot: rendererSnapshot(section, current, revision, ownerId), typography: current.typography };
  }

  readPluginFont(role: FontRole): Promise<ArrayBuffer | undefined> {
    return requestResult(this.#database.transaction(PREFERENCE_STORE).objectStore(PREFERENCE_STORE).get("plugin-font:" + role));
  }

  async commitRendererSettings(review: RendererReview, requested: RendererValue, typography?: AppearancePreferences["typography"],
    files?: PluginFontFiles): Promise<UiPreferences> {
    const value = rendererValue(review.section, requested);
    const before = review.expected.value;
    if (Object.keys(value).length !== Object.keys(before).length || Object.keys(value).some(key => !Object.hasOwn(before, key))) {
      throw new Error("The requested application settings changed.");
    }
    const changes: Partial<UiPreferences> = "theme" in value
      ? { theme: value.theme, locale: value.language, sessionNotificationsEnabled: value.notifications,
        composerSendShortcut: value.sendShortcut, composerFollowUpBehavior: value.followUpBehavior,
        webLinkOpenPreference: value.webLinks, localLinkOpenPreference: value.localLinks,
        streamFadeEnabled: value.streamFade === "on", messageNavRailEnabled: value.messageNavigation,
        worktreeModelNaming: value.worktreeModelNaming, showIgnoredDirectories: value.showIgnoredDirectories }
      : { ...value, ...(typography && { typography }) };
    return this.mutatePreferences(current => {
      const next = { ...current, ...changes };
      if ("theme" in value && "theme" in before && value.homeUsageDashboard !== undefined
        && before.homeUsageDashboard !== value.homeUsageDashboard) {
        next.homeUsageDashboardByOwner = withHomeUsageDashboard(current.homeUsageDashboardByOwner, review.ownerId, value.homeUsageDashboard);
      }
      return next;
    }, [], review, files);
  }

  /**
   * A preference mutation is one IndexedDB readwrite transaction. Every
   * renderer therefore applies its bounded patch to the latest durable value
   * instead of replacing changes committed by another application window from
   * a stale in-memory snapshot.
   */
  async mutatePreferences(mutation: UiPreferencesMutation, touched: readonly string[] = [], review?: RendererReview,
    files?: PluginFontFiles): Promise<UiPreferences> {
    review?.check();
    const transaction = this.#database.transaction(PREFERENCE_STORE, "readwrite");
    const store = transaction.objectStore(PREFERENCE_STORE);
    const stored = await requestResult<unknown>(store.get("ui"));
    const current = review ? readableSetupPreferences(stored) : stored === undefined ? DEFAULT_UI_PREFERENCES : normalizeUiPreferences(stored);
    if (review) {
      const revision = await requestResult(store.get(rendererRevisionKey(review.section)));
      review.check();
      if (!samePersistedValue(review.expected, rendererSnapshot(review.section, current, revision, review.ownerId))) {
        throw new Error("The current application settings have changed.");
      }
    }
    const edited = mutation(current);
    const replaced: FontRole[] = [];
    if (!files?.uiFont && (edited.uiFamily !== current.uiFamily || touched.includes("uiFamily"))) replaced.push("uiFont");
    if (!files?.codeFont && (edited.codeFamily !== current.codeFamily || touched.includes("codeFamily"))) replaced.push("codeFont");
    const candidate = canonicalUiPreferencesCandidate({ ...edited, typography: withoutPluginFonts(edited.typography, replaced) });
    const next = normalizeUiPreferences(candidate);
    if (!samePersistedValue(candidate, next)) throw new Error("The UI preference mutation produced an invalid current shape.");
    const changed = desktopAppearanceFields.filter(key => current[key] !== next[key] || touched.includes(key));
    if (changed.length) {
      const selected: unknown = await requestResult(store.get(setupAppearanceDefaults));
      if (Array.isArray(selected)) {
        const remaining = selected.filter(key => !changed.includes(key));
        if (remaining.length !== selected.length) store.put(remaining, setupAppearanceDefaults);
      }
    }
    const rendererEdits = rendererPreferenceFields.filter(key => current[key] !== next[key] || touched.includes(key));
    if (rendererEdits.length) {
      const defaults = rendererDefaults(await requestResult(store.get(setupRendererDefaults)));
      for (const key of rendererEdits) {
        // Explicit choices on these three controls include their default values.
        if (next[key] === DEFAULT_UI_PREFERENCES[key] && (key === "theme" || key === "locale" || key === "sessionNotificationsEnabled")) defaults.add(key);
        else defaults.delete(key);
      }
      store.put([...defaults], setupRendererDefaults);
    }
    // Revision and values share the transaction, including ordinary edits that
    // change a preference and later restore its original value during review.
    try {
      if (changed.length || !samePersistedValue(current.typography, next.typography) || review?.section === "appearance") {
        store.put(randomUuid(), rendererRevisionKey("appearance"));
      }
      if (rendererEdits.length || next.localLinkOpenPreference !== current.localLinkOpenPreference || review?.section === "preferences"
        || next.worktreeModelNaming !== current.worktreeModelNaming
        || next.showIgnoredDirectories !== current.showIgnoredDirectories
        || !samePersistedValue(next.homeUsageDashboardByOwner, current.homeUsageDashboardByOwner)) {
        store.put(randomUuid(), rendererRevisionKey("preferences"));
      }
      review?.check();
      if (current.composerSendShortcut !== next.composerSendShortcut
        && composerVoiceShortcutsConflict(next.composerSendShortcut, readVoiceInputPreferences().shortcut, currentAppShortcutPlatform())) {
        throw new Error("The composer shortcut conflicts with Voice Input.");
      }
      // Commit the font and its authorized owner with the same appearance revision.
      for (const role of fontRoles) {
        const font = next.typography.fonts?.[role];
        const file = files?.[role];
        if (font && file) store.put(file, "plugin-font:" + role);
        else if (!font && current.typography.fonts?.[role]) store.delete("plugin-font:" + role);
        else if (font && !samePersistedValue(font, current.typography.fonts?.[role])) throw new Error("Missing font resource.");
      }
      store.put(persistedUiPreferences(next), "ui");
      if (review) transaction.commit();
    } catch (error) {
      transaction.abort();
      throw error;
    }
    await transactionDone(transaction);
    publishCommittedPreferences(current, next);
    return next;
  }

  async readPreferences(): Promise<UiPreferences | undefined> {
    const value = await this.get<unknown>(PREFERENCE_STORE, "ui");
    return value === undefined ? undefined : normalizeUiPreferences(value);
  }

  /** Registered by the trusted Desktop document before serving any remote reads. */
  async initializeSetupAppearanceOwner(): Promise<string> {
    const transaction = this.#database.transaction(PREFERENCE_STORE, "readwrite"), store = transaction.objectStore(PREFERENCE_STORE);
    let id: unknown = await requestResult(store.get(setupAppearanceOwner));
    if (id === undefined) { id = crypto.randomUUID(); store.put(id, setupAppearanceOwner); }
    if (!isDesktopAppearanceStoreId(id)) throw new Error("The local appearance database identity is unreadable.");
    await transactionDone(transaction);
    return id;
  }

  async readSetupAppearance(clientStoreId: string, check: () => void): Promise<DesktopAppearanceValues> {
    check();
    const transaction = this.#database.transaction(PREFERENCE_STORE, "readonly"), store = transaction.objectStore(PREFERENCE_STORE);
    const [owner, stored, selected] = await Promise.all([requestResult(store.get(setupAppearanceOwner)), requestResult(store.get("ui")),
      requestResult(store.get(setupAppearanceDefaults))]);
    check();
    if (owner !== clientStoreId || !isDesktopAppearanceStoreId(owner)) throw new Error("The original appearance database is unavailable.");
    const settings = readableSetupPreferences(stored), defaults = appearanceDefaults(selected), result: DesktopAppearanceValues = {};
    for (const key of desktopAppearanceFields) {
      const value = settings[key];
      if ((value !== DEFAULT_UI_PREFERENCES[key] || defaults.has(key)) && isDesktopAppearanceValue(key, value)) Object.assign(result, { [key]: value });
    }
    return result;
  }

  async readSetupRendererPreferences(clientStoreId: string, check: () => void): Promise<RendererPreferenceValues> {
    check();
    const store = this.#database.transaction(PREFERENCE_STORE).objectStore(PREFERENCE_STORE);
    const [owner, stored, selected] = await Promise.all([requestResult(store.get(setupAppearanceOwner)), requestResult(store.get("ui")),
      requestResult(store.get(setupRendererDefaults))]);
    check();
    if (owner !== clientStoreId || !isDesktopAppearanceStoreId(owner)) throw new Error("The original application database is unavailable.");
    const current = readableSetupPreferences(stored), defaults = rendererDefaults(selected);
    const entries = Object.entries(current.appShortcutOverrides).map(([action, combo]) => ({ action, combo }));
    return readRendererPreferenceValues({ ...Object.fromEntries(rendererPreferenceFields
      .filter(key => (current[key] !== DEFAULT_UI_PREFERENCES[key] || defaults.has(key))
        && (key !== "locale" || current.locale !== "en-XA"))
      .map(key => [key, current[key]])), ...(entries.length ? { appShortcuts: { platform: currentAppShortcutPlatform(), entries } } : {}) });
  }

  async applySetupRendererPreferences(request: Extract<DesktopAppearanceRequest, { kind: "applyPreferences" }>, check: () => void) {
    const values = readRendererPreferenceValues(request.values), fields = rendererPreferenceFields.filter(key => values[key] !== undefined);
    const count = rendererPreferenceCount(values);
    if (!count || !/^[0-9a-f]{64}$/.test(request.operationKey) || !/^[0-9a-f]{64}$/.test(request.bodyHash)) throw new Error("Invalid application preference operation.");
    if (values.appShortcuts && values.appShortcuts.platform !== currentAppShortcutPlatform()) throw new Error("Shortcut platform changed.");
    check();
    const transaction = this.#database.transaction(PREFERENCE_STORE, "readwrite"), store = transaction.objectStore(PREFERENCE_STORE);
    const done = transactionDone(transaction); void done.catch(() => {});
    try {
      const receiptKey = "setup-renderer-receipt:" + request.operationKey;
      const [owner, original, stored, selected] = await Promise.all([requestResult(store.get(setupAppearanceOwner)), requestResult(store.get(receiptKey)),
        requestResult(store.get("ui")), requestResult(store.get(setupRendererDefaults))]);
      if (!isDesktopAppearanceStoreId(owner) || owner !== request.clientStoreId || this.rendererDocumentStoreId !== owner) throw new Error("The original application database is unavailable.");
      check();
      if (original !== undefined) {
        if (!original || original.bodyHash !== request.bodyHash || !Number.isInteger(original.appliedFields) || !Number.isInteger(original.retainedFields)
          || original.appliedFields < 0 || original.retainedFields < 0 || original.appliedFields + original.retainedFields !== count) throw new Error("Invalid original preference receipt.");
        await done;
        return { kind: "applied", appliedFields: original.appliedFields as number, retainedFields: original.retainedFields as number } as const;
      }
      const document = this.#rendererDocument!, approval = document.approvals.get(request.operationKey);
      let accepted = Boolean(approval && approval.bodyHash === request.bodyHash && Date.now() < approval.expiresAt);
      if (accepted) { try { approval!.current(); } catch { accepted = false; } }
      if (!accepted) { await done; return { kind: "reviewRejected" } as const; }
      const current = readableSetupPreferences(stored), defaults = rendererDefaults(selected), next = { ...current };
      let appliedFields = 0;
      for (const key of fields) {
        if (current[key] !== DEFAULT_UI_PREFERENCES[key] || defaults.has(key)) continue;
        if (key === "composerSendShortcut" && values.composerSendShortcut
          && composerVoiceShortcutsConflict(values.composerSendShortcut, readVoiceInputPreferences().shortcut, currentAppShortcutPlatform())) continue;
        Object.assign(next, { [key]: values[key] });
        if (values[key] === DEFAULT_UI_PREFERENCES[key]) defaults.add(key);
        appliedFields++;
      }
      if (values.appShortcuts) {
        const merged = mergeSetupAppShortcuts(values.appShortcuts, currentAppShortcutPlatform(), current.appShortcutOverrides);
        next.appShortcutOverrides = merged.next;
        appliedFields += merged.accepted.length;
      }
      const counts = { appliedFields, retainedFields: count - appliedFields };
      check();
      if (appliedFields) {
        store.put(randomUuid(), rendererRevisionKey("preferences"));
        store.put(persistedUiPreferences(next), "ui"); store.put([...defaults], setupRendererDefaults);
      }
      store.put({ bodyHash: request.bodyHash, ...counts }, receiptKey);
      transaction.commit();
      await done;
      document.approvals.delete(request.operationKey);
      publishCommittedPreferences(current, next);
      return { kind: "applied", ...counts } as const;
    } catch (error) {
      try { transaction.abort(); } catch { /* The transaction may have finished. */ }
      await done.catch(() => {});
      throw error;
    }
  }

  async applySetupAppearance(request: Extract<DesktopAppearanceRequest, { kind: "apply" }>, check: () => void) {
    const values = readDesktopAppearanceValues(request.values), fields = desktopAppearanceFields.filter(key => values[key] !== undefined);
    if (!fields.length || !/^[0-9a-f]{64}$/.test(request.operationKey) || !/^[0-9a-f]{64}$/.test(request.bodyHash)) throw new Error("Invalid appearance operation.");
    check();
    const transaction = this.#database.transaction(PREFERENCE_STORE, "readwrite"), store = transaction.objectStore(PREFERENCE_STORE);
    const done = transactionDone(transaction); void done.catch(() => {});
    try {
      const receiptKey = "setup-appearance-receipt:" + request.operationKey;
      const [owner, stored, selected, original] = await Promise.all([requestResult(store.get(setupAppearanceOwner)), requestResult(store.get("ui")),
        requestResult(store.get(setupAppearanceDefaults)), requestResult(store.get(receiptKey))]);
      if (!isDesktopAppearanceStoreId(owner) || owner !== request.clientStoreId) throw new Error("The original appearance database is unavailable.");
      check();
      if (original !== undefined) {
        if (!original || original.bodyHash !== request.bodyHash || !Number.isInteger(original.appliedFields) || !Number.isInteger(original.retainedFields)
          || original.appliedFields < 0 || original.retainedFields < 0 || original.appliedFields + original.retainedFields !== fields.length) {
          throw new Error("The original appearance receipt has a different body.");
        }
        await done;
        return { appliedFields: original.appliedFields as number, retainedFields: original.retainedFields as number };
      }
      const current = readableSetupPreferences(stored), defaults = appearanceDefaults(selected), next = { ...current };
      let appliedFields = 0;
      for (const key of fields) {
        if (current[key] !== DEFAULT_UI_PREFERENCES[key] || defaults.has(key)
          || key === "uiFamily" && current.typography.fonts?.uiFont || key === "codeFamily" && current.typography.fonts?.codeFont) continue;
        Object.assign(next, { [key]: values[key] });
        if (values[key] === DEFAULT_UI_PREFERENCES[key]) defaults.add(key);
        appliedFields++;
      }
      const counts = { appliedFields, retainedFields: fields.length - appliedFields };
      check();
      if (appliedFields) {
        store.put(randomUuid(), rendererRevisionKey("appearance"));
        store.put(persistedUiPreferences(next), "ui");
        store.put([...defaults], setupAppearanceDefaults);
      }
      store.put({ bodyHash: request.bodyHash, ...counts }, receiptKey);
      transaction.commit();
      await done;
      if (!sameAppearanceProjection(current, next)) publishAppearancePreferencesChange();
      return counts;
    } catch (error) {
      try { transaction.abort(); } catch { /* The transaction may have already finished. */ }
      await done.catch(() => {});
      throw error;
    }
  }

  private async originKey(): Promise<CryptoKey> {
    if (!persistentWebSecretEncryptionAvailable()) throw new Error("Persistent Web credentials require HTTPS or the Desktop application.");
    const existing = await this.get<CryptoKey>(KEY_STORE, "origin-aes-gcm");
    if (existing !== undefined) return existing;
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    await this.put(KEY_STORE, "origin-aes-gcm", key);
    return key;
  }

  private async get<T>(store: string, key: IDBValidKey): Promise<T | undefined> {
    const transaction = this.#database.transaction(store, "readonly");
    const request = transaction.objectStore(store).get(key);
    const value = await requestResult<T | undefined>(request);
    await transactionDone(transaction);
    return value;
  }

  private async getAll<T>(store: string): Promise<readonly T[]> {
    const transaction = this.#database.transaction(store, "readonly");
    const request = transaction.objectStore(store).getAll();
    const value = await requestResult<T[]>(request);
    await transactionDone(transaction);
    return value;
  }

  private async put(store: string, key: IDBValidKey, value: unknown): Promise<void> {
    const transaction = this.#database.transaction(store, "readwrite");
    transaction.objectStore(store).put(value, key);
    await transactionDone(transaction);
  }
}

const DASHBOARD_OWNER_LIMIT = 256;

function validDashboardOwner(owner: string | undefined): owner is string {
  return validPersonalizationOwnerId(owner) && owner.trim() === owner && !/[\ud800-\udfff]/u.test(owner);
}

function validDashboardOverrides(value: unknown): value is Readonly<Record<string, boolean>> {
  if (value === null || typeof value !== "object" || Object.prototype.toString.call(value) !== "[object Object]") return false;
  const entries = Object.entries(value);
  return entries.length <= DASHBOARD_OWNER_LIMIT
    && entries.every(([ownerId, enabled]) => validDashboardOwner(ownerId) && typeof enabled === "boolean");
}

export function withHomeUsageDashboard(current: Readonly<Record<string, boolean>>, ownerId: string | undefined, enabled: boolean) {
  if (!validDashboardOwner(ownerId)) throw new Error("Connect to a node before changing its home dashboard.");
  if (!Object.hasOwn(current, ownerId) && Object.keys(current).length >= DASHBOARD_OWNER_LIMIT) {
    throw new Error("Too many saved dashboard preferences.");
  }
  return { ...current, [ownerId]: enabled };
}

/** Reads only the active Orchestrator owner's instructions; owners never share text. */
export function personalizationPromptForOwner(prompts: PersonalizationPrompts, ownerId: string | undefined): string {
  if (!validPersonalizationOwnerId(ownerId)) return "";
  return Object.prototype.hasOwnProperty.call(prompts, ownerId) ? prompts[ownerId] ?? "" : "";
}

/**
 * Returns a bounded owner map. Re-saving an owner moves it to the newest end,
 * so the least recently changed entry is the one discarded at the cap.
 */
export function withPersonalizationPrompt(
  prompts: PersonalizationPrompts,
  ownerId: string,
  value: string
): PersonalizationPrompts {
  if (!validPersonalizationOwnerId(ownerId)) throw new Error("A valid service owner is required for personalization.");
  if (value.length > PERSONALIZATION_PROMPT_MAX_LENGTH) {
    throw new Error(`Personalization instructions cannot exceed ${PERSONALIZATION_PROMPT_MAX_LENGTH} characters.`);
  }
  if (value.includes("\0")) throw new Error("Personalization instructions cannot contain null characters.");
  const entries = Object.entries(normalizePersonalizationPrompts(prompts))
    .filter(([candidate]) => candidate !== ownerId);
  if (value.length > 0) entries.push([ownerId, value]);
  return Object.fromEntries(entries.slice(-PERSONALIZATION_PROMPT_MAX_OWNERS));
}

export function normalizePersonalizationPrompts(value: unknown): PersonalizationPrompts {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  const entries: [string, string][] = [];
  for (const [ownerId, prompt] of Object.entries(value as Record<string, unknown>)) {
    if (!validPersonalizationOwnerId(ownerId)) continue;
    if (typeof prompt !== "string" || prompt.length === 0 || prompt.length > PERSONALIZATION_PROMPT_MAX_LENGTH || prompt.includes("\0")) continue;
    entries.push([ownerId, prompt]);
  }
  return Object.fromEntries(entries.slice(-PERSONALIZATION_PROMPT_MAX_OWNERS));
}

function validPersonalizationOwnerId(value: string | undefined): value is string {
  return value !== undefined
    && value.length > 0
    && value.length <= 256
    && !/[\u0000-\u001f\u007f]/u.test(value)
    && value !== "__proto__"
    && value !== "constructor"
    && value !== "prototype";
}

export function normalizeWorktreeProjectKey(rawKey: string | null | undefined): string {
  if (typeof rawKey !== "string") return "";
  let normalized = normalizeStoredProjectPath(rawKey);
  if (normalized === "" || normalized.length > 1_024 || /[\u0000-\u001f\u007f]/u.test(normalized)) return "";
  normalized = normalized.replace(/^[A-Z]:/u, (drive) => drive.toLowerCase());
  if (
    normalized === ""
    || normalized === "__proto__"
    || normalized === "constructor"
    || normalized === "prototype"
  ) return "";
  return normalized;
}

export function sparseProfileProjectKey(owner: string | undefined, root: string | undefined): string {
  const repository = normalizeWorktreeProjectKey(root);
  return repository && owner ? sha256HexSync(new TextEncoder().encode(JSON.stringify([owner, repository]))) : "";
}

function normalizeWorktreeProfiles(value: unknown): UiPreferences["worktreeProfilesByProject"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([key, profile]) =>
    /^[a-f0-9]{64}$/u.test(key) && (profile === null || validSparseProfile(profile))).slice(-128));
}

export function withProjectWorktreeProfile(
  value: UiPreferences["worktreeProfilesByProject"], key: string, profile: WorktreeSparseProfileSelection | null
): UiPreferences["worktreeProfilesByProject"] {
  if (!/^[a-f0-9]{64}$/u.test(key) || profile !== null && !validSparseProfile(profile)) {
    throw new Error("The project checkout selection is invalid.");
  }
  const next = { ...normalizeWorktreeProfiles(value) };
  delete next[key];
  next[key] = profile;
  return normalizeWorktreeProfiles(next);
}

export function normalizeWorktreeEnabledByProject(value: unknown): Readonly<Record<string, boolean>> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  const entries = new Map<string, boolean>();
  for (const [rawKey, enabled] of Object.entries(value as Record<string, unknown>)) {
    if (typeof enabled !== "boolean") continue;
    const key = normalizeWorktreeProjectKey(rawKey);
    if (key === "") continue;
    if (entries.has(key)) entries.delete(key);
    entries.set(key, enabled);
  }
  return Object.fromEntries([...entries.entries()].slice(-WORKTREE_ENABLED_BY_PROJECT_MAX_KEYS));
}

export function withProjectWorktreeEnabled(
  current: Readonly<Record<string, boolean>> | undefined,
  projectKey: string,
  enabled: boolean
): Readonly<Record<string, boolean>> {
  const key = normalizeWorktreeProjectKey(projectKey);
  if (key === "") throw new Error("A valid project key is required for worktree preferences.");
  const entries = Object.entries(normalizeWorktreeEnabledByProject(current))
    .filter(([candidate]) => candidate !== key);
  entries.push([key, enabled]);
  return Object.fromEntries(entries.slice(-WORKTREE_ENABLED_BY_PROJECT_MAX_KEYS));
}

export type WorktreePreference = "main" | "immediate" | "on-demand";

/** An absent override follows the global setting. An explicit false keeps the main checkout. */
export function projectWorktreeOverride(
  preferences: Partial<UiPreferences>, projectKey: string
): WorktreePreference | undefined {
  const key = normalizeWorktreeProjectKey(projectKey);
  const projects = preferences.worktreeEnabledByProject;
  if (!key || !projects || !Object.hasOwn(projects, key)) return;
  if (!projects[key]) return "main";
  return preferences.worktreeOnDemandByProject?.[key] === true ? "on-demand" : "immediate";
}

export function globalWorktreePreference(preferences: Partial<UiPreferences>): WorktreePreference {
  return !preferences.newSessionWorktreeEnabled ? "main" : preferences.newSessionWorktreeOnDemand ? "on-demand" : "immediate";
}

export function withWorktreePreference(
  current: UiPreferences, projectKey: string | undefined, mode: WorktreePreference | "follow"
): UiPreferences {
  if (projectKey === undefined) {
    if (mode === "follow") throw new Error("The global checkout choice must be explicit.");
    return { ...current, newSessionWorktreeEnabled: mode !== "main", newSessionWorktreeOnDemand: mode === "on-demand" };
  }
  const key = normalizeWorktreeProjectKey(projectKey);
  if (!key) throw new Error("A valid project key is required for worktree preferences.");
  const enabled = mode === "follow"
    ? Object.fromEntries(Object.entries(current.worktreeEnabledByProject).filter(([candidate]) => candidate !== key))
    : withProjectWorktreeEnabled(current.worktreeEnabledByProject, key, mode !== "main");
  const onDemand = Object.fromEntries(Object.keys(enabled)
    .filter(candidate => enabled[candidate] && (candidate === key ? mode === "on-demand" : current.worktreeOnDemandByProject?.[candidate] === true))
    .map(candidate => [candidate, true]));
  return { ...current, worktreeEnabledByProject: enabled, worktreeOnDemandByProject: onDemand };
}

export function resolveProjectWorktreeEnabled(
  preferences: {
    readonly newSessionWorktreeEnabled?: boolean;
    readonly worktreeEnabledByProject?: Readonly<Record<string, boolean>>;
  } | undefined,
  projectKey: string | null | undefined
): boolean {
  const key = normalizeWorktreeProjectKey(projectKey);
  const map = preferences?.worktreeEnabledByProject;
  if (key !== "" && map !== undefined && Object.hasOwn(map, key)) {
    return Boolean(map[key]);
  }
  return Boolean(preferences?.newSessionWorktreeEnabled);
}

export function normalizeWorktreeClutterSnoozedUntilByTarget(value: unknown): Readonly<Record<string, number>> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  const entries = new Map<string, number>();
  for (const [rawKey, untilMs] of Object.entries(value as Record<string, unknown>)) {
    if (typeof untilMs !== "number" || !Number.isSafeInteger(untilMs) || untilMs <= 0) continue;
    const key = normalizeWorktreeProjectKey(rawKey);
    if (key === "") continue;
    if (entries.has(key)) entries.delete(key);
    entries.set(key, untilMs);
  }
  return Object.fromEntries([...entries.entries()].slice(-WORKTREE_CLUTTER_SNOOZE_MAX_KEYS));
}

export function withWorktreeClutterSnoozedUntil(
  current: Readonly<Record<string, number>> | undefined,
  targetKey: string,
  untilMs: number
): Readonly<Record<string, number>> {
  const key = normalizeWorktreeProjectKey(targetKey);
  if (key === "") throw new Error("A valid target key is required to snooze worktree clutter alerts.");
  const entries = Object.entries(normalizeWorktreeClutterSnoozedUntilByTarget(current))
    .filter(([candidate]) => candidate !== key);
  if (Number.isSafeInteger(untilMs) && untilMs > 0) {
    entries.push([key, untilMs]);
  }
  return Object.fromEntries(entries.slice(-WORKTREE_CLUTTER_SNOOZE_MAX_KEYS));
}

export function isWorktreeClutterSnoozed(
  preferences: { readonly worktreeClutterSnoozedUntilByTarget?: Readonly<Record<string, number>> } | undefined,
  targetKey: string | null | undefined,
  nowMs = Date.now()
): boolean {
  const key = normalizeWorktreeProjectKey(targetKey);
  const map = preferences?.worktreeClutterSnoozedUntilByTarget;
  if (key === "" || map === undefined || !Object.hasOwn(map, key)) return false;
  return (map[key] ?? 0) > nowMs;
}

export function normalizeNewSessionLocalDraft(value: unknown): NewSessionLocalDraft | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const rawSelection = record["selection"];
  if (rawSelection === null || typeof rawSelection !== "object" || Array.isArray(rawSelection)) return undefined;
  const selectionRecord = rawSelection as Record<string, unknown>;
  const selection = selectionRecord["kind"] === "unselected" && Object.keys(selectionRecord).length === 1
    ? { kind: "unselected" as const }
    : selectionRecord["kind"] === "target" && validId(selectionRecord["targetId"])
    ? { kind: "target" as const, targetId: selectionRecord["targetId"] }
    : selectionRecord["kind"] === "dialogue" && validId(selectionRecord["backendId"])
      ? { kind: "dialogue" as const, backendId: selectionRecord["backendId"] }
      : undefined;
  if (selection === undefined || typeof record["text"] !== "string") return undefined;
  const rawEditorDocument = record["editorDocument"];
  if (rawEditorDocument === null || typeof rawEditorDocument !== "object" || Array.isArray(rawEditorDocument)) return undefined;
  const editorRecord = rawEditorDocument as Record<string, unknown>;
  if (editorRecord["type"] !== "doc" || !Array.isArray(editorRecord["content"])) return undefined;
  const editorDocument = normalizeComposerDocument(rawEditorDocument);
  const nativeRecord = record["nativeStart"];
  const nativeStart = nativeRecord !== null && typeof nativeRecord === "object" && !Array.isArray(nativeRecord)
    ? normalizeNativeStart(nativeRecord as Record<string, unknown>)
    : undefined;
  if (nativeStart === undefined) return undefined;
  const permissionMode = normalizePermissionMode(record["permissionMode"]);
  const mentions = normalizeDraftMentions(record["mentions"]);
  if (mentions === undefined) return undefined;
  const inlineMentionRanges = normalizeComposerInlineMentionRanges(record["inlineMentionRanges"], composerDocumentPlainText(editorDocument), mentions);
  if (inlineMentionRanges === undefined) return undefined;
  const attachments = normalizeLiveAttachments(record["attachments"]);
  const browserComments = normalizeLiveBrowserComments(record["browserComments"]);
  const extraDirectoryIds = normalizeExtraDirectoryIds(record["extraDirectoryIds"]);
  const rawWorktree = record["worktree"];
  const worktree = normalizeNewSessionWorktreeDraft(rawWorktree);
  if (rawWorktree !== undefined && worktree === undefined) return undefined;
  const preparation = normalizeProvisionalTaskReceipt(record["preparation"]);
  if (record["preparation"] !== undefined && preparation === undefined) return undefined;
  const contactsDialogue = record["contactsDialogue"];
  const dialogue = contactsDialogue !== null && typeof contactsDialogue === "object" && !Array.isArray(contactsDialogue)
    ? contactsDialogue as Record<string, unknown> : undefined;
  const taskModelGroupId = record["taskModelGroupId"];
  const team = record["team"];
  if (team !== undefined && !validTaskTeam(team)) return undefined;
  const extensionCommand = extensionCommandInDraft(record["text"], normalizeExtensionSuggestionBinding(record["extensionCommand"]));
  if (record["extensionCommand"] !== undefined && !extensionCommand) return undefined;
  return {
    ...(extensionCommand && { extensionCommand }),
    ...(team && { team }),
    ...(preparation === undefined ? {} : { preparation }),
    ...(nativeStart.kind === "fresh" && validId(taskModelGroupId) && taskModelGroupId.length <= 96 ? { taskModelGroupId } : {}),
    ...(typeof dialogue?.["requestId"] === "string" && /^[a-f0-9-]{36}$/u.test(dialogue["requestId"])
      && typeof dialogue["name"] === "string" && dialogue["name"].trim() !== "" && dialogue["name"].length <= 120
      ? { contactsDialogue: { requestId: dialogue["requestId"], name: dialogue["name"] } } : {}),
    selection,
    nativeStart,
    providerId: typeof record["providerId"] === "string" ? record["providerId"] : "",
    modelId: typeof record["modelId"] === "string" ? record["modelId"] : "",
    ...(typeof record["effort"] === "string" && record["effort"].length > 0 ? { effort: record["effort"] } : {}),
    fastMode: record["fastMode"] === "ultrafast" ? "ultrafast" : record["fastMode"] === true,
    permissionMode,
    planMode: record["planMode"] === true,
    ...(worktree === undefined ? {} : { worktree }),
    text: record["text"],
    builtinSkillIntent: builtinSkillIntentForText(record["text"], record["builtinSkillIntent"]),
    editorDocument,
    mentions,
    ...(inlineMentionRanges.length === 0 ? {} : { inlineMentionRanges }),
    attachments,
    browserComments,
    ...(extraDirectoryIds === undefined ? {} : { extraDirectoryIds }),
    ...(record["voiceDictation"] === true && record["text"].trim() !== "" ? { voiceDictation: true } : {})
  };
}

export function normalizeProvisionalTaskReceipt(value: unknown): import("./model.js").ProvisionalTaskReceipt | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some(key => !["draftId", "operationId", "configurationKey", "sessionId", "discardOperationId", "adoptOperationId"].includes(key))
    || typeof record["draftId"] !== "string" || !/^[a-zA-Z0-9_-]{16,128}$/u.test(record["draftId"])
    || !validId(record["operationId"]) || typeof record["configurationKey"] !== "string"
    || record["configurationKey"].length < 2 || record["configurationKey"].length > 16_384
    || record["sessionId"] !== undefined && !validId(record["sessionId"])
    || record["discardOperationId"] !== undefined && !validId(record["discardOperationId"])
    || record["adoptOperationId"] !== undefined && !validId(record["adoptOperationId"])) return undefined;
  return { draftId: record["draftId"], operationId: record["operationId"], configurationKey: record["configurationKey"],
    ...(record["sessionId"] === undefined ? {} : { sessionId: record["sessionId"] as string }),
    ...(record["discardOperationId"] === undefined ? {} : { discardOperationId: record["discardOperationId"] as string }),
    ...(record["adoptOperationId"] === undefined ? {} : { adoptOperationId: record["adoptOperationId"] as string }) };
}

export function normalizePendingExtensionUse(value: unknown): PendingExtensionUseView | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const ownerValue = record["owner"];
  if (ownerValue === null || typeof ownerValue !== "object" || Array.isArray(ownerValue)) return undefined;
  const ownerRecord = ownerValue as Record<string, unknown>;
  const owner: PendingExtensionUseView["owner"] | undefined = ownerRecord["kind"] === "resource"
    && validExtensionIdentity(ownerRecord["resourceId"])
    && validExtensionIdentity(ownerRecord["discoveredRevision"])
    && validPositiveDecimal(ownerRecord["resourceRevision"])
    ? {
        kind: "resource",
        resourceId: ownerRecord["resourceId"],
        discoveredRevision: ownerRecord["discoveredRevision"],
        resourceRevision: ownerRecord["resourceRevision"]
      }
    : ownerRecord["kind"] === "mcp"
      && validExtensionIdentity(ownerRecord["serverId"])
      && validPositiveDecimal(ownerRecord["serverRevision"])
      ? { kind: "mcp", serverId: ownerRecord["serverId"], serverRevision: ownerRecord["serverRevision"] }
      : undefined;
  if (owner === undefined
    || typeof record["extensionId"] !== "string"
    || !/^extension_[a-f0-9]{32}$/u.test(record["extensionId"])
    || !validPositiveDecimal(record["extensionRevision"])
    || !validExtensionCommandName(record["commandName"])
    || !validExtensionIdentity(record["runtimeSessionId"])
    || !validExtensionDisplayName(record["displayName"])) return undefined;
  return {
    extensionId: record["extensionId"],
    extensionRevision: record["extensionRevision"],
    commandName: record["commandName"],
    runtimeSessionId: record["runtimeSessionId"],
    displayName: record["displayName"],
    owner
  };
}

function normalizeExtensionSuggestionBinding(value: unknown): NewSessionLocalDraft["extensionCommand"] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const owner = normalizePendingExtensionSuggestionOwner(record["owner"]);
  const recommendation = normalizeExtensionRecommendation(record["recommendation"]);
  if (owner === undefined || recommendation === undefined || !validExtensionId(record["extensionId"])
    || !validExtensionRevision(record["extensionRevision"]) || !validExtensionSuggestionContextKey(record["contextKey"])
    || !validExtensionIdentity(record["backendId"])
    || record["targetId"] !== undefined && !validExtensionIdentity(record["targetId"])) return undefined;
  return {
    extensionId: record["extensionId"], extensionRevision: record["extensionRevision"], owner, recommendation,
    contextKey: record["contextKey"], backendId: record["backendId"],
    ...(record["targetId"] === undefined ? {} : { targetId: record["targetId"] })
  };
}

export function normalizePendingExtensionSuggestion(value: unknown): PendingExtensionSuggestionView | undefined {
  const binding = normalizeExtensionSuggestionBinding(value);
  if (!binding) return undefined;
  const record = value as Record<string, unknown>;
  const draft = normalizeNewSessionLocalDraft(record["draft"]);
  const runtimeSessionId = record["runtimeSessionId"];
  const selectedLabel = record["selectedLabel"];
  const selectedPrompt = record["selectedPrompt"];
  if (draft === undefined
    || !validRecommendationNonce(record["nonce"])
    || record["phase"] !== "setup" && record["phase"] !== "ready"
    || typeof selectedLabel !== "string" || typeof selectedPrompt !== "string"
    || !selectedRecommendationMatches(binding.recommendation, selectedLabel, selectedPrompt)
    || runtimeSessionId !== undefined && !validExtensionIdentity(runtimeSessionId)) return undefined;
  return {
    ...binding,
    nonce: record["nonce"],
    phase: record["phase"],
    selectedLabel,
    selectedPrompt,
    ...(runtimeSessionId === undefined ? {} : { runtimeSessionId }),
    draft
  };
}

export interface ExtensionSuggestionHistory {
  readonly recentIds: readonly string[];
  readonly usedInstallations: Readonly<Record<string, number>>;
}

function extensionSuggestionHistory(value: unknown): ExtensionSuggestionHistory {
  const record = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const uses = record.usedInstallations;
  const usedInstallations: Record<string, number> = {};
  if (uses && typeof uses === "object" && !Array.isArray(uses)) {
    for (const [id, addedAt] of Object.entries(uses)) {
      if (validExtensionId(id) && typeof addedAt === "number" && Number.isSafeInteger(addedAt) && addedAt >= 0) {
        usedInstallations[id] = addedAt;
      }
    }
  }
  return { recentIds: normalizeRecentExtensionSuggestions(record.recentIds), usedInstallations };
}

export function normalizeRecentExtensionSuggestions(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  for (const candidate of value) {
    if (!validExtensionId(candidate) || result.includes(candidate)) continue;
    result.push(candidate);
    if (result.length === 5) break;
  }
  return result;
}

function normalizePendingExtensionSuggestionOwner(value: unknown): PendingExtensionSuggestionView["owner"] | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const owner = value as Record<string, unknown>;
  if (owner["kind"] === "resource" && validExtensionIdentity(owner["resourceId"])
    && validExtensionIdentity(owner["discoveredRevision"]) && validExtensionRevision(owner["resourceRevision"])) {
    return {
      kind: "resource",
      resourceId: owner["resourceId"],
      discoveredRevision: owner["discoveredRevision"],
      resourceRevision: owner["resourceRevision"]
    };
  }
  if (owner["kind"] === "mcp" && validExtensionIdentity(owner["serverId"])
    && validExtensionRevision(owner["serverRevision"])) {
    return { kind: "mcp", serverId: owner["serverId"], serverRevision: owner["serverRevision"] };
  }
  if (owner["kind"] === "source" && /^extension_source_[a-f0-9]{32}$/u.test(String(owner["sourceId"] ?? ""))
    && validExtensionRevision(owner["sourceRevision"])
    && /^extension_source_entry_[a-f0-9]{32}$/u.test(String(owner["entryId"] ?? ""))
    && /^sha256:[a-f0-9]{64}$/u.test(String(owner["contentRevision"] ?? ""))) {
    return {
      kind: "source",
      sourceId: String(owner["sourceId"]),
      sourceRevision: owner["sourceRevision"],
      entryId: String(owner["entryId"]),
      contentRevision: String(owner["contentRevision"])
    };
  }
  return undefined;
}

function selectedRecommendationMatches(
  recommendation: PendingExtensionSuggestionView["recommendation"],
  label: unknown,
  prompt: unknown
): boolean {
  if (typeof label !== "string" || typeof prompt !== "string") return false;
  return recommendation.label === label && recommendation.prompt === prompt
    || Object.values(recommendation.locales ?? {}).some((localized) => localized?.label === label && localized.prompt === prompt);
}

function validRecommendationNonce(value: unknown): value is string {
  return typeof value === "string"
    && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value);
}

function validExtensionSuggestionContextKey(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 16_384 || /[\u0000-\u001f\u007f]/u.test(value)) return false;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.length >= 6 && parsed.length <= 16
      && parsed.every((part) => typeof part === "string" && part.length <= 4_096 && !/[\u0000-\u001f\u007f]/u.test(part)
        || typeof part === "number" && Number.isSafeInteger(part) && part >= 0)
      && JSON.stringify(parsed) === value;
  } catch {
    return false;
  }
}

function validExtensionId(value: unknown): value is string {
  return typeof value === "string" && /^extension_[a-f0-9]{32}$/u.test(value);
}

function validExtensionRevision(value: unknown): value is string {
  return typeof value === "string" && value.length <= 20 && /^[1-9][0-9]*$/u.test(value)
    && BigInt(value) <= 18_446_744_073_709_551_615n;
}

function validExtensionIdentity(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 4_096
    && value === value.trim() && !/[\u0000-\u001f\u007f]/u.test(value);
}

function validPositiveDecimal(value: unknown): value is string {
  return typeof value === "string" && /^[1-9][0-9]*$/u.test(value);
}

function validExtensionCommandName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256
    && value === value.trim() && !/[\s\u0000-\u001f\u007f]/u.test(value);
}

function validExtensionDisplayName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512
    && value === value.trim() && !/[\u0000-\u001f\u007f]/u.test(value);
}

function normalizeNewSessionWorktreeDraft(
  value: unknown
): NewSessionLocalDraft["worktree"] | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const sourceRef = record["sourceRef"];
  if (sourceRef !== undefined && (
    typeof sourceRef !== "string" || sourceRef.length === 0 || sourceRef.length > 1_024
    || sourceRef !== sourceRef.trim() || /[\u0000-\u001f\u007f\u2028\u2029]/u.test(sourceRef)
  )) return undefined;
  const sparseProfile = record["sparseProfile"];
  if (sparseProfile !== undefined && sparseProfile !== null && !validSparseProfile(sparseProfile)) return undefined;
  const linked = record["linked"] as Partial<NonNullable<NonNullable<NewSessionLocalDraft["worktree"]>["linked"]>> | undefined;
  const onDemand = record["onDemand"];
  if (onDemand !== undefined && (onDemand !== true || record["enabled"] !== true || linked !== undefined)) return undefined;
  if (linked !== undefined && (!linked || typeof linked.worktreeKey !== "string" || !linked.worktreeKey || linked.worktreeKey.length > 1024
    || typeof linked.branch !== "string" || linked.branch.length > 1024 || /[\u0000-\u001f\u007f]/u.test(linked.worktreeKey + linked.branch))) return undefined;
  return {
    enabled: record["enabled"] === true,
    ...(onDemand && { onDemand: true as const }),
    ...(sourceRef === undefined ? {} : { sourceRef }),
    refreshRemote: record["refreshRemote"] === true,
    ...(sparseProfile === undefined ? {} : { sparseProfile }),
    ...(linked === undefined ? {} : { linked: { worktreeKey: linked.worktreeKey!, branch: linked.branch! } })
  };
}

function normalizeNativeStart(value: Record<string, unknown>): NewSessionLocalDraft["nativeStart"] | undefined {
  if (value["kind"] === "fresh") return { kind: "fresh" };
  return value["kind"] === "attach" && validId(value["reference"])
    ? { kind: "attach", reference: value["reference"] }
    : undefined;
}

function normalizeDraftMentions(value: unknown): readonly ComposerMentionDraft[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const mentions = normalizeComposerMentions(value);
  // Durable drafts use one current shape. Silently dropping an unknown or
  // incomplete mention would change the user's input authority.
  if (mentions.length !== value.length) return undefined;
  const identities = new Set<string>();
  for (const candidate of value) {
    if (candidate === null || typeof candidate !== "object" || !validId(candidate.id)) return undefined;
    if (identities.has(candidate.id)) return undefined;
    identities.add(candidate.id);
  }
  return mentions;
}

function normalizePermissionMode(value: unknown): PermissionMode {
  return value === "acceptEdits" || value === "auto" || value === "bypassPermissions" ? value : "ask";
}

export function normalizeComposerMentions(value: unknown): readonly ComposerMentionDraft[] {
  if (!Array.isArray(value)) return [];
  const result: ComposerMentionDraft[] = [];
  const seenIds = new Set<string>();
  for (const candidate of value) {
    if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const record = candidate as Record<string, unknown>;
    if (!validId(record["id"]) || !validId(record["reference"]) || typeof record["label"] !== "string") continue;
    if (record["kind"] === "message") {
      if (
        !validMessageIdentity(record["id"])
        || !validMessageIdentity(record["sessionId"])
        || !validMessageIdentity(record["reference"])
        || (record["role"] !== "user" && record["role"] !== "assistant")
        || (record["sourceEventId"] !== undefined && !validMessageIdentity(record["sourceEventId"]))
      ) continue;
      if (seenIds.has(record["id"])) continue;
      result.push({
        id: record["id"],
        kind: "message",
        reference: record["reference"],
        label: record["label"].trim().slice(0, 120) || "Untitled task",
        sessionId: record["sessionId"],
        role: record["role"],
        ...(record["sourceEventId"] === undefined ? {} : { sourceEventId: record["sourceEventId"] })
      });
      seenIds.add(record["id"]);
      continue;
    }
    if ((record["kind"] !== "workspace" && record["kind"] !== "resource" && record["kind"] !== "artifact" && record["kind"] !== "session")
      || typeof record["token"] !== "string") continue;
    if (record["kind"] === "artifact" && (
      record["workspaceId"] !== undefined
      || !validMessageIdentity(record["reference"])
      || !validSessionMentionIdentity(record["sourceSessionId"])
    )) continue;
    if (record["kind"] === "session" && (
      record["workspaceId"] !== undefined || record["directory"] !== undefined || record["lineRange"] !== undefined
      || !validSessionMentionIdentity(record["reference"])
    )) continue;
    if (record["kind"] === "resource") {
      if (
        record["workspaceId"] !== undefined || record["directory"] !== undefined || record["lineRange"] !== undefined
        || !validResourceRevision(record["discoveredRevision"])
        || !validResourceVersion(record["resourceVersion"])
        || !Number.isSafeInteger(record["runtimeGeneration"]) || Number(record["runtimeGeneration"]) < 1
      ) continue;
      if (seenIds.has(record["id"])) continue;
      result.push({
        id: record["id"],
        kind: "resource",
        reference: record["reference"],
        label: record["label"],
        token: record["token"],
        discoveredRevision: record["discoveredRevision"],
        resourceVersion: record["resourceVersion"],
        runtimeGeneration: Number(record["runtimeGeneration"])
      });
      seenIds.add(record["id"]);
      continue;
    }
    if (record["kind"] === "artifact") {
      if (record["directory"] !== undefined || record["lineRange"] !== undefined || seenIds.has(record["id"])) continue;
      result.push({
        id: record["id"],
        kind: "artifact",
        reference: record["reference"],
        label: record["label"],
        token: record["token"],
        sourceSessionId: String(record["sourceSessionId"])
      });
      seenIds.add(record["id"]);
      continue;
    }
    if (record["kind"] === "session") {
      if (seenIds.has(record["id"])) continue;
      result.push({
        id: record["id"],
        kind: "session",
        reference: record["reference"],
        label: record["label"],
        token: record["token"]
      });
      seenIds.add(record["id"]);
      continue;
    }
    if (record["directory"] !== undefined && (record["kind"] !== "workspace" || typeof record["directory"] !== "boolean")) continue;
    const lineRange = record["lineRange"];
    if (lineRange !== undefined && (record["kind"] !== "workspace" || record["directory"] === true
      || lineRange === null || typeof lineRange !== "object" || Array.isArray(lineRange)
      || !("startLine" in lineRange) || !("endLine" in lineRange)
      || typeof lineRange.startLine !== "number" || typeof lineRange.endLine !== "number"
      || !Number.isInteger(lineRange.startLine) || !Number.isInteger(lineRange.endLine)
      || lineRange.startLine < 1 || lineRange.endLine < lineRange.startLine || lineRange.endLine > 0xffff_ffff)) continue;
    if (seenIds.has(record["id"])) continue;
    result.push({
      id: record["id"],
      kind: "workspace",
      reference: record["reference"],
      label: record["label"],
      token: record["token"],
      ...(record["directory"] === undefined ? {} : { directory: record["directory"] as boolean }),
      ...(lineRange === undefined ? {} : { lineRange: {
        startLine: (lineRange as { startLine: number }).startLine,
        endLine: (lineRange as { endLine: number }).endLine
      } }),
      ...(validId(record["workspaceId"]) ? { workspaceId: record["workspaceId"] } : {})
    });
    seenIds.add(record["id"]);
  }
  return result;
}

function validMessageIdentity(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 1_024 && !/[\u0000-\u001f\u007f]/u.test(value);
}

function validSessionMentionIdentity(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 1_024
    && value === value.trim() && !/[\u0000-\u001f\u007f\u2028\u2029]/u.test(value);
}

function validResourceRevision(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 4_096
    && value === value.trim() && !/[\u0000-\u001f\u007f\u2028\u2029]/u.test(value);
}

function validResourceVersion(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 20 || !/^[1-9][0-9]*$/u.test(value)) return false;
  return BigInt(value) <= 18_446_744_073_709_551_615n;
}

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 4_096;
}

function normalizeExtraDirectoryIds(value: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return undefined;
  const ids = value
    .filter((candidate): candidate is string => typeof candidate === "string" && candidate.length > 0 && candidate.length <= 256 && !/[\\/\u0000-\u001f\u007f]/u.test(candidate))
    .slice(0, 32);
  return [...new Set(ids)];
}

function normalizeLiveAttachments(value: unknown): readonly AttachmentDraft[] {
  if (!Array.isArray(value)) return [];
  const attachments: AttachmentDraft[] = [];
  for (const candidate of value) {
    if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const record = candidate as Record<string, unknown>;
    if (!validAttachmentId(record["id"]) || (record["kind"] !== "image" && record["kind"] !== "file") || !(record["file"] instanceof File)) continue;
    const annotationStrokes = normalizeImageAnnotationStrokes(record["annotationStrokes"]);
    if (annotationStrokes === null || record["kind"] !== "image" && annotationStrokes !== undefined) continue;
    const rawRendered = record["renderedAnnotation"] as Partial<NonNullable<AttachmentDraft["renderedAnnotation"]>> | undefined;
    const renderedStrokes = rawRendered === undefined ? undefined : normalizeImageAnnotationStrokes(rawRendered.strokes);
    const renderedAnnotation = annotationStrokes !== undefined && rawRendered && typeof rawRendered.name === "string"
      && (rawRendered.mediaType === "image/png" || rawRendered.mediaType === "image/jpeg")
      && rawRendered.data instanceof Uint8Array && rawRendered.data.length > 0
      && renderedStrokes && sameImageAnnotationStrokes(renderedStrokes, annotationStrokes)
      ? { name: rawRendered.name, mediaType: rawRendered.mediaType, data: Uint8Array.from(rawRendered.data), strokes: renderedStrokes }
      : undefined;
    attachments.push({
      id: record["id"],
      kind: record["kind"],
      file: record["file"],
      ...(annotationStrokes === undefined ? {} : { annotationStrokes }),
      ...(renderedAnnotation === undefined ? {} : { renderedAnnotation })
    });
  }
  return attachments;
}

function normalizeLiveBrowserComments(value: unknown): readonly BrowserCommentDraftItem[] {
  if (!Array.isArray(value)) return [];
  const items: BrowserCommentDraftItem[] = [];
  const ids = new Set<string>();
  const markers = new Set<number>();
  for (const candidate of value) {
    if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const record = candidate as Record<string, unknown>;
    const id = record["id"];
    const markerNumber = record["markerNumber"];
    const pageUrl = record["pageUrl"];
    const comment = record["comment"];
    const target = normalizeBrowserCommentTarget(record["target"]);
    const styleChanges = normalizeBrowserCommentStyleChanges(record["styleChanges"]);
    const screenshot = normalizeLiveAttachments([record["screenshot"]])[0];
    if (
      !validAttachmentId(id)
      || ids.has(id)
      || typeof markerNumber !== "number"
      || !Number.isSafeInteger(markerNumber)
      || markerNumber < 1
      || markerNumber > MAXIMUM_BROWSER_COMMENT_MARKER_NUMBER
      || markers.has(markerNumber)
      || typeof pageUrl !== "string"
      || typeof comment !== "string"
      || target === undefined
      || screenshot?.kind !== "image"
    ) continue;
    ids.add(id);
    markers.add(markerNumber);
    items.push({
      id,
      markerNumber,
      pageUrl: sanitizeBrowserCommentPageUrl(pageUrl),
      target,
      comment: comment.trim().slice(0, 8_000),
      screenshot,
      ...(styleChanges.length === 0 ? {} : { styleChanges })
    });
  }
  return items;
}

function restorePersistedBrowserComments(value: unknown): readonly BrowserCommentDraftItem[] {
  if (!Array.isArray(value)) return [];
  const restored = value.map((candidate) => {
    if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) return undefined;
    const record = candidate as Record<string, unknown>;
    const screenshot = restorePersistedAttachments([record["screenshot"]])[0];
    if (screenshot === undefined) return undefined;
    return { ...record, screenshot };
  }).filter((item): item is Record<string, unknown> & { readonly screenshot: AttachmentDraft } => item !== undefined);
  return normalizeLiveBrowserComments(restored);
}

function restorePersistedAttachments(value: unknown): readonly AttachmentDraft[] {
  if (!Array.isArray(value)) return [];
  const attachments: AttachmentDraft[] = [];
  for (const candidate of value) {
    if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const record = candidate as Record<string, unknown>;
    if (
      !validAttachmentId(record["id"])
      || (record["kind"] !== "image" && record["kind"] !== "file")
      || !(record["bytes"] instanceof Blob)
    ) continue;
    const name = safeAttachmentName(record["name"]);
    const mediaType = safeMediaType(record["mediaType"]);
    const lastModified = typeof record["lastModified"] === "number" && Number.isSafeInteger(record["lastModified"]) && record["lastModified"] >= 0
      ? record["lastModified"]
      : 0;
    const annotationStrokes = normalizeImageAnnotationStrokes(record["annotationStrokes"]);
    if (annotationStrokes === null || record["kind"] !== "image" && annotationStrokes !== undefined) continue;
    const rawRendered = record["renderedAnnotation"] as Partial<PersistedRenderedAnnotation> | undefined;
    const renderedStrokes = rawRendered === undefined ? undefined : normalizeImageAnnotationStrokes(rawRendered.strokes);
    let renderedAnnotation: AttachmentDraft["renderedAnnotation"];
    if (annotationStrokes !== undefined && rawRendered && typeof rawRendered.name === "string"
      && (rawRendered.mediaType === "image/png" || rawRendered.mediaType === "image/jpeg")
      && rawRendered.data instanceof Uint8Array && rawRendered.data.byteLength > 0
      && renderedStrokes && sameImageAnnotationStrokes(renderedStrokes, annotationStrokes)) {
      renderedAnnotation = {
        name: safeAttachmentName(rawRendered.name),
        mediaType: rawRendered.mediaType,
        data: Uint8Array.from(rawRendered.data),
        strokes: renderedStrokes
      };
    }
    attachments.push({
      id: record["id"],
      kind: record["kind"],
      file: new File([record["bytes"]], name, { type: mediaType, lastModified }),
      ...(annotationStrokes === undefined ? {} : { annotationStrokes }),
      ...(renderedAnnotation === undefined ? {} : { renderedAnnotation })
    });
  }
  return attachments;
}

function newDraftSelectionMatches(draft: NewSessionLocalDraft, origin: PairedNewDraftOrigin): boolean {
  return origin.target ? draft.selection.kind === "target" && draft.selection.targetId === origin.target.id
    : draft.selection.kind === "dialogue" && draft.selection.backendId === origin.backendId;
}

function persistNewSessionLocalDraft(draft: NewSessionLocalDraft): PersistedNewSessionLocalDraft {
  return {
    ...draft,
    attachments: draft.attachments.map(persistAttachment),
    browserComments: (draft.browserComments ?? []).map((item) => ({
      ...item,
      screenshot: persistAttachment(item.screenshot)
    }))
  };
}

function restoreNewSessionLocalDraft(value: unknown): NewSessionLocalDraft | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  return normalizeNewSessionLocalDraft({
    ...record,
    attachments: restorePersistedAttachments(record["attachments"]),
    browserComments: restorePersistedBrowserComments(record["browserComments"])
  });
}

function persistPendingExtensionSuggestion(value: PendingExtensionSuggestionView): PersistedPendingExtensionSuggestion {
  return { ...value, draft: persistNewSessionLocalDraft(value.draft) };
}

function restorePendingExtensionSuggestion(value: unknown): PendingExtensionSuggestionView | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const draft = restoreNewSessionLocalDraft(record["draft"]);
  return draft === undefined ? undefined : normalizePendingExtensionSuggestion({ ...record, draft });
}

function rawPendingExtensionSuggestionNonce(value: unknown): string | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const nonce = (value as Record<string, unknown>)["nonce"];
  return validRecommendationNonce(nonce) ? nonce : undefined;
}

function samePendingExtensionSuggestionState(
  left: PendingExtensionSuggestionView,
  right: PendingExtensionSuggestionView
): boolean {
  return left.nonce === right.nonce
    && left.phase === right.phase
    && left.extensionId === right.extensionId
    && left.extensionRevision === right.extensionRevision
    && samePendingExtensionSuggestionOwner(left.owner, right.owner)
    && sameExtensionRecommendation(left.recommendation, right.recommendation)
    && left.selectedLabel === right.selectedLabel
    && left.selectedPrompt === right.selectedPrompt
    && left.contextKey === right.contextKey
    && left.runtimeSessionId === right.runtimeSessionId
    && left.backendId === right.backendId
    && left.targetId === right.targetId
    && sameNewSessionLocalDraft(left.draft, right.draft);
}

function samePendingExtensionSuggestionOwner(
  left: PendingExtensionSuggestionView["owner"],
  right: PendingExtensionSuggestionView["owner"]
): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === "resource" && right.kind === "resource") {
    return left.resourceId === right.resourceId && left.discoveredRevision === right.discoveredRevision
      && left.resourceRevision === right.resourceRevision;
  }
  if (left.kind === "mcp" && right.kind === "mcp") {
    return left.serverId === right.serverId && left.serverRevision === right.serverRevision;
  }
  return left.kind === "source" && right.kind === "source"
    && left.sourceId === right.sourceId && left.sourceRevision === right.sourceRevision
    && left.entryId === right.entryId && left.contentRevision === right.contentRevision;
}

function sameNewSessionLocalDraft(left: NewSessionLocalDraft, right: NewSessionLocalDraft): boolean {
  return JSON.stringify(newSessionDraftScalarProjection(left)) === JSON.stringify(newSessionDraftScalarProjection(right))
    && sameAttachmentList(left.attachments, right.attachments)
    && sameBrowserCommentList(left.browserComments ?? [], right.browserComments ?? []);
}

function newSessionDraftScalarProjection(draft: NewSessionLocalDraft): Omit<NewSessionLocalDraft, "attachments" | "browserComments"> {
  const { attachments: _attachments, browserComments: _browserComments, ...projection } = draft;
  return projection;
}

function sameAttachmentList(left: readonly AttachmentDraft[], right: readonly AttachmentDraft[]): boolean {
  return left.length === right.length && left.every((attachment, index) => {
    const candidate = right[index];
    return candidate !== undefined && attachment.id === candidate.id && attachment.kind === candidate.kind
      && attachment.file.name === candidate.file.name && attachment.file.type === candidate.file.type
      && attachment.file.size === candidate.file.size && attachment.file.lastModified === candidate.file.lastModified
      && sameImageAnnotationStrokes(attachment.annotationStrokes, candidate.annotationStrokes);
  });
}

function sameBrowserCommentList(left: readonly BrowserCommentDraftItem[], right: readonly BrowserCommentDraftItem[]): boolean {
  return left.length === right.length && left.every((item, index) => {
    const candidate = right[index];
    if (candidate === undefined) return false;
    const { screenshot: leftScreenshot, ...leftScalar } = item;
    const { screenshot: rightScreenshot, ...rightScalar } = candidate;
    return JSON.stringify(leftScalar) === JSON.stringify(rightScalar)
      && sameAttachmentList([leftScreenshot], [rightScreenshot]);
  });
}

function normalizeDraftPartnerReplyQuote(value: unknown): ComposerDraft["replyQuote"] {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("The task draft reply quote is invalid.");
  }
  const row = value as Record<string, unknown>;
  const generation = typeof row["generation"] === "bigint"
    ? row["generation"]
    : typeof row["generation"] === "string" && /^[1-9]\d{0,15}$/u.test(row["generation"])
      ? BigInt(row["generation"])
      : undefined;
  if (generation === undefined || generation < 1n || generation > BigInt(Number.MAX_SAFE_INTEGER)
    || typeof row["eventId"] !== "string" || !validConnectionIdentity(row["eventId"], 256)
    || typeof row["messageId"] !== "string" || !validConnectionIdentity(row["messageId"], 256)
    || (row["role"] !== "user" && row["role"] !== "assistant")
    || typeof row["excerpt"] !== "string" || row["excerpt"].length > 280) {
    throw new Error("The task draft reply quote is invalid.");
  }
  return { generation, eventId: row["eventId"], messageId: row["messageId"], role: row["role"], excerpt: row["excerpt"] };
}

function normalizeDraftPartnerTodoQuote(value: unknown): ComposerDraft["todoQuote"] {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("The task draft affair quote is invalid.");
  }
  const row = value as Record<string, unknown>;
  const revision = typeof row["revision"] === "bigint"
    ? row["revision"]
    : typeof row["revision"] === "string" && /^[1-9]\d{0,15}$/u.test(row["revision"])
      ? BigInt(row["revision"])
      : undefined;
  if (revision === undefined || revision < 1n || revision > BigInt(Number.MAX_SAFE_INTEGER)
    || typeof row["partnerId"] !== "string" || !validConnectionIdentity(row["partnerId"], 256)
    || typeof row["todoId"] !== "string" || !validConnectionIdentity(row["todoId"], 256)
    || typeof row["title"] !== "string" || row["title"].length === 0 || row["title"].length > 300) {
    throw new Error("The task draft affair quote is invalid.");
  }
  return { partnerId: row["partnerId"], todoId: row["todoId"], revision, title: row["title"] };
}

function persistComposerDraft(draft: ComposerDraft): PersistedComposerDraft {
  const browserComments = normalizeLiveBrowserComments(draft.browserComments);
  const extraDirectoryIds = normalizeExtraDirectoryIds(draft.extraDirectoryIds);
  const replyQuote = normalizeDraftPartnerReplyQuote(draft.replyQuote);
  const todoQuote = normalizeDraftPartnerTodoQuote(draft.todoQuote);
  const mentions = normalizeDraftMentions(draft.mentions);
  if (mentions === undefined) throw new Error("The task draft mention identities are invalid.");
  const editorDocument = normalizeComposerDocument(draft.editorDocument, draft.text);
  const inlineMentionRanges = normalizeComposerInlineMentionRanges(draft.inlineMentionRanges, composerDocumentPlainText(editorDocument), mentions);
  if (inlineMentionRanges === undefined) throw new Error("The task draft mention occurrences are invalid.");
  return {
    text: draft.text,
    builtinSkillIntent: builtinSkillIntentForText(draft.text, draft.builtinSkillIntent),
    deliveryMode: draft.deliveryMode,
    mentions,
    ...(replyQuote === undefined ? {} : { replyQuote }),
    ...(todoQuote === undefined ? {} : { todoQuote }),
    ...(inlineMentionRanges.length === 0 ? {} : { inlineMentionRanges }),
    ...(draft.editorDocument === undefined ? {} : { editorDocument }),
    ...(extraDirectoryIds === undefined ? {} : { extraDirectoryIds }),
    ...(draft.voiceDictation === true && draft.text.trim() !== "" ? { voiceDictation: true } : {}),
    attachments: draft.attachments.map(persistAttachment),
    browserComments: browserComments.map(item => ({ ...item, screenshot: persistAttachment(item.screenshot) }))
  };
}

function restoreComposerDraft(persisted: PersistedComposerDraft): ComposerDraft {
  const mentions = normalizeDraftMentions(persisted.mentions);
  if (mentions === undefined) throw new Error("The task draft mention identities are invalid.");
  const editorDocument = normalizeComposerDocument(persisted.editorDocument, persisted.text);
  const inlineMentionRanges = normalizeComposerInlineMentionRanges(persisted.inlineMentionRanges, composerDocumentPlainText(editorDocument), mentions);
  if (inlineMentionRanges === undefined) throw new Error("The task draft mention occurrences are invalid.");
  const extraDirectoryIds = normalizeExtraDirectoryIds(persisted.extraDirectoryIds);
  const replyQuote = normalizeDraftPartnerReplyQuote(persisted.replyQuote);
  const todoQuote = normalizeDraftPartnerTodoQuote(persisted.todoQuote);
  return {
    text: persisted.text,
    builtinSkillIntent: builtinSkillIntentForText(persisted.text, persisted.builtinSkillIntent),
    deliveryMode: persisted.deliveryMode,
    mentions,
    ...(replyQuote === undefined ? {} : { replyQuote }),
    ...(todoQuote === undefined ? {} : { todoQuote }),
    ...(inlineMentionRanges.length === 0 ? {} : { inlineMentionRanges }),
    ...(persisted.editorDocument === undefined ? {} : { editorDocument }),
    attachments: restorePersistedAttachments(persisted.attachments),
    browserComments: restorePersistedBrowserComments(persisted.browserComments),
    ...(extraDirectoryIds === undefined ? {} : { extraDirectoryIds }),
    ...(persisted.voiceDictation === true && persisted.text.trim() !== "" ? { voiceDictation: true } : {})
  };
}

function persistAttachment(attachment: AttachmentDraft): PersistedAttachment {
  return {
    id: attachment.id,
    kind: attachment.kind,
    name: safeAttachmentName(attachment.file.name),
    mediaType: safeMediaType(attachment.file.type),
    lastModified: Number.isSafeInteger(attachment.file.lastModified) && attachment.file.lastModified >= 0 ? attachment.file.lastModified : 0,
    bytes: attachment.file,
    ...(attachment.annotationStrokes === undefined ? {} : { annotationStrokes: attachment.annotationStrokes }),
    ...(attachment.renderedAnnotation === undefined || attachment.annotationStrokes === undefined
      || !sameImageAnnotationStrokes(attachment.renderedAnnotation.strokes, attachment.annotationStrokes) ? {} : {
        renderedAnnotation: {
          name: safeAttachmentName(attachment.renderedAnnotation.name),
          mediaType: attachment.renderedAnnotation.mediaType,
          data: Uint8Array.from(attachment.renderedAnnotation.data),
          strokes: attachment.renderedAnnotation.strokes
        }
      })
  };
}

function validAttachmentId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(value);
}

function safeAttachmentName(value: unknown): string {
  if (typeof value !== "string") return "attachment";
  const basename = value.split(/[\\/]/u).at(-1)?.replace(/[\u0000-\u001f\u007f]/gu, "").trim().slice(0, 255);
  return basename || "attachment";
}

function safeMediaType(value: unknown): string {
  return typeof value === "string" && value.length <= 255 && !/[\u0000-\u001f\u007f]/u.test(value) ? value : "";
}

function newSessionDraftKey(scope: string): string {
  if (scope.length === 0) throw new Error("A new-task draft scope is required.");
  return `${NEW_SESSION_DRAFT_PREFIX}${scope}`;
}

function pairedNewComposerClearKey(profile: ConnectionProfile): string {
  return `${newSessionDraftKey(`${profile.serverId}\u0000${profile.id}`)}\u0000paired-clear`;
}

function recentProjectsKey(scope: string): string {
  if (scope.length === 0) throw new Error("A recent-project owner scope is required.");
  return `${RECENT_PROJECTS_PREFIX}${scope}`;
}

function pendingExtensionUseKey(scope: string): string {
  if (scope.length === 0) throw new Error("A new-task draft scope is required.");
  return `${PENDING_EXTENSION_USE_PREFIX}${scope}`;
}

function pendingExtensionSuggestionKey(scope: string): string {
  if (scope.length === 0) throw new Error("A new-task draft scope is required.");
  return `${PENDING_EXTENSION_SUGGESTION_PREFIX}${scope}`;
}

function recentExtensionSuggestionsKey(scope: string): string {
  if (scope.length === 0) throw new Error("A new-task draft scope is required.");
  return `${RECENT_EXTENSION_SUGGESTIONS_PREFIX}${scope}`;
}

function readSetupGroupOperation(groupId: SetupGroupId, saved: unknown): SetupGroupOperation {
  const record = typeof saved === "object" && saved !== null ? saved : undefined;
  const operationId = record && "operationId" in record ? record.operationId : saved;
  if (typeof operationId !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu.test(operationId)) throw new Error("Invalid saved settings operation.");
  if (typeof saved === "string") return { groupId, operationId };
  if (!record || !("intentDigest" in record) || typeof record.intentDigest !== "string" || !/^[0-9a-f]{64}$/u.test(record.intentDigest)) {
    throw new Error("Invalid saved settings operation.");
  }
  return { groupId, operationId, intentDigest: record.intentDigest };
}

function setupSettingsOperationKey(profile: ConnectionProfile, group: SetupGroupId): string {
  return `setup-settings-group\u0000${extensionSettingsProfileKey(profile)}\u0000${group}`;
}

function extensionSettingsOperationKey(profile: ConnectionProfile, extensionId: string): string {
  if (!extensionId || extensionId.length > 128 || /[\u0000-\u001f\u007f]/u.test(extensionId)) throw new Error("The plugin settings installation identity is invalid.");
  return `extension-settings-operation\u0000${extensionSettingsProfileKey(profile)}\u0000${extensionId}`;
}

/** The readwrite transaction holds the origin lock while the localStorage operations settle in microtasks. */
export async function withLocalReceiptLock<T>(owner: Window, key: string, update: () => Promise<T>): Promise<T> {
  if (owner.navigator.locks) return owner.navigator.locks.request(key, update);
  const database = await openDatabase();
  try {
    const transaction = database.transaction(DRAFT_STORE, "readwrite");
    const [value] = await Promise.all([requestResult(transaction.objectStore(DRAFT_STORE).getKey(key)).then(update), transactionDone(transaction)]);
    return value;
  } finally { database.close(); }
}

function openCurrentDatabase(): Promise<IDBDatabase> {
  if (databaseOpenInFlight !== undefined) return databaseOpenInFlight;
  const pending = openAndValidateCurrentDatabase();
  databaseOpenInFlight = pending;
  void pending.then(
    () => {
      if (databaseOpenInFlight === pending) databaseOpenInFlight = undefined;
    },
    () => {
      if (databaseOpenInFlight === pending) databaseOpenInFlight = undefined;
    }
  );
  return pending;
}

async function openAndValidateCurrentDatabase(): Promise<IDBDatabase> {
  const database = await openDatabase();
  if (!hasCurrentDatabaseSchema(database)) {
    database.close();
    throw new Error("The local UI state schema is unsupported.");
  }
  return prepareOpenDatabase(database);
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolvePromise, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      for (const store of CURRENT_OBJECT_STORES) {
        if (!database.objectStoreNames.contains(store)) database.createObjectStore(store);
      }
    };
    request.onsuccess = () => resolvePromise(request.result);
    request.onerror = () => reject(request.error ?? new Error("Could not open local UI state."));
  });
}

function hasCurrentDatabaseSchema(database: IDBDatabase): boolean {
  return database.version === DATABASE_VERSION
    && database.objectStoreNames.length === CURRENT_OBJECT_STORES.length
    && CURRENT_OBJECT_STORES.every((store) => database.objectStoreNames.contains(store));
}

function prepareOpenDatabase(database: IDBDatabase): IDBDatabase {
  database.onversionchange = () => database.close();
  return database;
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolvePromise, reject) => {
    request.onsuccess = () => resolvePromise(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB operation failed."));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    transaction.oncomplete = () => resolvePromise();
    transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction was aborted."));
    transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB transaction failed."));
  });
}
