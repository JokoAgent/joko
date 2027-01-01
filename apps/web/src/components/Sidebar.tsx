import { Fragment, useContext } from "react";
import { SidebarScrollAnchor } from "./SidebarScrollAnchor.js";
import { SidebarLocationContext, useRevealScheduleGroup, useSidebarTaskLocation } from "./sidebar-task-location.js";
import { useProvisionalTaskPreview } from "../provisional-draft-preview.js";
import { inspectorLayoutOwner, openInspectorExtension } from "./inspector-layout.js";
import { ExtensionHostTaskPages, ExtensionHostUiScope, ExtensionHostUiSlot } from "./ExtensionHostUi.js";
import type { DragEvent as ReactDragEvent, JSX, KeyboardEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, ReactNode, RefObject } from "react";
import { useCallback, useEffect, useEffectEvent, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { savedConnectionProfileKey } from "../connection-owner.js";
import { partnerSourceKey } from "../partner-sources.js";
import { matchesPartnerChannelFilters, matchesTaskCreator, taskBackendIds, taskCreatorKey, toggleTaskBackend, toggleTaskCreator, toggleTaskPlugin,
  type TaskBackendSelection, type TaskCreator, type TaskCreatorFilter } from "@joko/contracts";
import { buildPublicTaskLink, matchesTaskListStatus, matchExplicitConversationSearchText, parseConversationSearchQuery, ProjectArchiveBlocker, setConversationSearchAll, taskInboxSections, taskSnoozeDeadline, type GetProjectArchivePreviewResponse, type OfflineInboxEntry, type TaskInboxSection } from "@joko/contracts";
import { cachedInboxSources, hasPartnerTaskIdentity, inboxSectionForSource, inboxSignalsAt, liveInboxSources, type RemoteInboxChoice } from "../task-inbox-sources.js";
import { findOfflineInboxEntry, projectOfflineInboxChoice } from "../offline-task-inbox.js";
import { selectTaskBatch, type TaskBatchSelection } from "../task-batch.js";
import { useTaskSnoozeClock } from "../use-task-snooze-clock.js";
import {
  AlignJustify,
  LocateFixed,
  Activity,
  Archive,
  ArchiveRestore,
  Bot,
  Box,
  Boxes,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  CircleDot,
  Clock,
  Coins,
  Code2,
  Copy,
  Ellipsis,
  ExternalLink,
  FileOutput,
  FileText,
  Filter,
  FolderOpen,
  FolderKanban,
  Folders,
  GitBranch,
  GitPullRequest,
  Globe2,
  LayoutDashboard,
  LayoutGrid,
  LayoutList,
  Laptop,
  LoaderCircle,
  MessageSquare,
  Info,
  Inbox,
  PanelRight,
  Pause,
  Pin,
  Play,
  Search,
  Sparkles,
  Settings,
  Tags,
  SlidersHorizontal,
  SquarePen,
  Rows2,
  Trash2,
  Terminal,
  Undo2,
  Wallet,
  Wrench,
  X
} from "lucide-react";
import type { AppController, AppRoute, RemoteSessionMessageSearchProject } from "../controller.js";
import { PartnerSearchResult, useSidebarPartnerSearch, type PartnerSearchOption } from "./SidebarPartnerSearch.js";
import { SidebarPartners, useSidebarPartners } from "./SidebarPartners.js";
import { SidebarConversationList, SidebarPartnerView } from "./SidebarPartnerView.js";
import type { AppSnapshot, ConnectionProfile, ExtensionCatalogEntryView, FederatedSessionMessageSearchMatchView, FederatedSessionMessageSearchOutcome, FederatedSessionMessageSearchPage, InboxTaskSource, MachineCacheView, MachinePresenceView, MachineSessionCacheView, ScheduleView, SessionMessageSearchFiltersView, SessionMessageSearchMatchView, SessionTitleSuggestionView, SessionView, TargetView } from "../model.js";
import { navigationProjectSessionIds, pinnedNavigationSessionIds, projectWorkspacePaths, remoteMachineProfileKey, selectedRemoteMachineCaches, type MachineSelection } from "../machine-federation.js";
import type { NativeTaskStatusLiveSource } from "../native-task-status-sources.js";
import type { NavigationMode } from "../navigation-layout.js";
import {
  cancelSessionWindowDragPreviewForSession,
  finishSessionWindowDragPreview,
  startSessionWindowDragPreview
} from "../session-window-drag-preview.js";
import {
  isSidebarNewWindowActivation,
  isSidebarPrimaryModifier,
  preventMiddleClickAutoscroll,
  sessionTaskLink,
  sidebarNewWindowShortcutLabel,
  type SessionWindowMessageAnchor,
  type SidebarClickModifiers
} from "../session-window-navigation.js";
import type { SessionProjectNavigationPlacement } from "../session-project-navigation.js";
import { portableSessionExportSupported } from "../portable-session-ui.js";
import { sidebarSessionListView, SIDEBAR_PROJECT_LIST_MINIMUM_VISIBLE } from "../sidebar-session-list.js";
import {
  groupSidebarScheduleSessions,
  sidebarScheduleEntryActivityAt,
  sidebarScheduleEntrySessions,
  type SidebarScheduleSessionEntry,
  type SidebarScheduleSessionGroup
} from "../sidebar-schedule-groups.js";
import {
  advanceSidebarViewedPriority,
  createSidebarDoneAttentionVisibilityState,
  createSidebarViewedPriorityState,
  filterSidebarSessions,
  holdSidebarViewedPriorityRank,
  liveAwaitingSessionIds,
  manualSidebarOrderAfterVisibleReorder,
  normalizeManualSidebarOrder,
  promoteNewPinnedSidebarIds,
  reconcileSidebarDoneAttentionVisibility,
  sameSidebarOrder,
  sidebarGroupIndicatorState,
  sidebarContentFilterCount,
  sidebarLastActivityCutoff,
  sidebarNavigationProjectId,
  DEFAULT_SIDEBAR_PARTNER_LIST,
  sidebarOwnerLayoutFor,
  sidebarSessionIndicatorState,
  sortSidebarSessions,
  sortSidebarTargets,
  toggleSidebarProjectFilter,
  toggleSidebarSessionInfoField,
  visibleSidebarAttention,
  type SidebarDisplayPreferences,
  type SidebarLayout,
  type SidebarListDisplayFilters,
  type SidebarListMode,
  type SidebarListSourceFilters,
  type SidebarOwnerLayout,
  type SidebarOwnerLayouts,
  type SidebarPluginInstance,
  type SidebarPriorityContext,
  type SidebarRightStatus,
  type SidebarSessionInfoField,
  SIDEBAR_DIALOGUE_FILTER_ID
} from "../sidebar-layout.js";
import { workspaceSelectedFileStore } from "../workspace-selected-file.js";
import { useActiveCollaborationLeads } from "./TaskActivity.js";
import { TaskSnoozeDialog } from "./TaskInboxPage.js";
import { PinnedCardMasonry } from "./PinnedCardMasonry.js";
import { type FuzzyTextMatch, type SidebarFuzzyMatch } from "./coding-ui-behavior.js";
import {
  ALL_CONVERSATION_SEARCH_FILTERS,
  CONVERSATION_SEARCH_RESULT_LIMIT,
  conversationSearchHighlightRanges,
  flattenConversationSearchOptions,
  matchesSearchTaskSource,
  moveConversationSearchSelection,
  projectConversationSearchResults,
  resolveConversationSearchActivation,
  type ConversationSearchLastActivityFilter,
  type ConversationSearchOption,
  type ConversationSearchResult,
  type ConversationSearchSort,
  type ConversationSearchStatusFilter
} from "./conversation-search.js";
import type { Translator } from "./types.js";
import { eventMatchesAppShortcut, currentAppShortcutPlatform } from "../app-shortcuts.js";
import type { PaletteProjectNavigation, PaletteTaskScope } from "./command-palette-tasks.js";
import { sidebarDiagnosticOwner } from "../sidebar-diagnostics.js";
import { SidebarErrorBoundary, type SidebarRecovery } from "./SidebarErrorBoundary.js";
import { SidebarFrameBody, SidebarFrameShell, type SidebarFrameProps } from "./SidebarFrame.js";
import { sidebarSessionInfoPieces } from "./sidebar-session-info.js";
import { peerWorktreeArchiveBlocker } from "../worktree-removal-preflight.js";
import { SortableList } from "./SortableList.js";
import { Button, IconButton, Modal, TipSummary, cx, formatRelativeTime, CheckboxControl, SelectControl } from "./ui.js";
import "./sidebar-organizer.css";
import { SESSION_SPLIT_DRAG_TYPE } from "./SessionSplitView.js";
import { SESSION_LINK_DRAG_MIME } from "./composer-internal-drop.js";
import { MachineDeviceStrip, MachineSwitcherMenu } from "./MachineSwitcherMenu.js";
import { scheduleDisplayStatus } from "./scheduler-list.js";

function ExtensionShortcutIcon({ extension }: { readonly extension: ExtensionCatalogEntryView }): JSX.Element {
  switch (extension.mainView?.icon) {
    case "activity": return <Activity aria-hidden="true" />;
    case "box": return <Box aria-hidden="true" />;
    case "code": return <Code2 aria-hidden="true" />;
    case "fileText": return <FileText aria-hidden="true" />;
    case "globe": return <Globe2 aria-hidden="true" />;
    case "layout": return <LayoutDashboard aria-hidden="true" />;
    case "search": return <Search aria-hidden="true" />;
    case "sparkles": return <Sparkles aria-hidden="true" />;
    case "terminal": return <Terminal aria-hidden="true" />;
    case "tool": return <Wrench aria-hidden="true" />;
    default: return <Boxes aria-hidden="true" />;
  }
}
import { ScheduleDeleteDialog } from "./ScheduleDeleteDialog.js";
import type { GeneratedSessionDisposition, ScheduleDeletionPreview } from "../schedule-deletion.js";
import { CodeHostPullRequestSidebarBadge, codeHostPullRequestTooltip } from "./CodeHostPullRequestSummary.js";
import { dialogueBackends } from "./new-session-options.js";
import { SidebarHoverCard, type SidebarHoverCardTriggerProps } from "./SidebarHoverCard.js";
import { TaskTagDot, TaskTagDots, taskTagDisplayName } from "./TaskTags.js";
import { ProjectIcon } from "./ProjectIcon.js";
import { type ProjectArtworkSource, useDisplayedProjectIcon } from "./ProjectArtwork.js";
import { PairedWorkerOriginMark } from "./PairedWorkerOriginMark.js";

export const CONVERSATION_KEYWORD_DEBOUNCE_MS = 250;
export const CONVERSATION_HYBRID_DEBOUNCE_MS = 900;
const MESSAGE_SEARCH_DAY_MS = 24 * 60 * 60 * 1_000;
const SESSION_ACTION_MENU_WIDTH = 180;
const SESSION_ACTION_MENU_ESTIMATED_HEIGHT = 560;
const SESSION_ACTION_MENU_OFFSET = 4;
const SESSION_ACTION_MENU_VIEWPORT_MARGIN = 8;
const SESSION_PROJECT_MENU_WIDTH = 224;
const SESSION_PROJECT_MENU_ESTIMATED_HEIGHT = 280;
const EMPTY_SESSION_ID_SET: ReadonlySet<string> = new Set();
const SIDEBAR_LIST_MENU_WIDTH = 248;
const SIDEBAR_LIST_MENU_ESTIMATED_HEIGHT = 470;
const SIDEBAR_LIST_MENU_OFFSET = 7;
const SIDEBAR_RAIL_PANEL_CLOSE_GRACE_MS = 120;
const SIDEBAR_RAIL_PANEL_KEEPALIVE_SELECTOR = ".sidebar-rail-panel, [data-sidebar-rail-trigger], .sidebar-project-actions-menu, .session-menu-popover, .session-project-menu-popover, [role='dialog'], [role='alertdialog']";
const MESSAGE_SEARCH_ACTIVITY_DAYS: Readonly<Record<Exclude<ConversationSearchLastActivityFilter, "all">, number>> = {
  "1d": 1,
  "3d": 3,
  "7d": 7,
  "30d": 30
};

interface RemoteMachineSearchOptionBase {
  readonly key: string;
  readonly profileId: string;
  readonly machineName: string;
  readonly presence: MachinePresenceView;
  readonly session: MachineSessionCacheView;
  readonly source: "live" | "cache";
  readonly reachable: boolean;
}

export interface RemoteMachineSessionSearchOption extends RemoteMachineSearchOptionBase {
  readonly kind: "remoteSession";
  readonly titleMatched: boolean;
  readonly titleRanges?: readonly { readonly start: number; readonly end: number }[];
  readonly hits: readonly SessionMessageSearchMatchView[];
}

export interface RemoteMachineMessageSearchOption extends RemoteMachineSearchOptionBase {
  readonly kind: "remoteMessage";
  readonly source: "live";
  readonly reachable: true;
  readonly match: SessionMessageSearchMatchView;
}

export interface RemoteMachineExpandSearchOption extends RemoteMachineSearchOptionBase {
  readonly kind: "remoteExpand";
  readonly source: "live";
  readonly reachable: true;
  readonly hiddenHitCount: number;
}

export type RemoteMachineSearchOption = RemoteMachineSessionSearchOption | RemoteMachineMessageSearchOption | RemoteMachineExpandSearchOption;

export interface RemoteMachineSearchResult extends RemoteMachineSearchOptionBase {
  readonly titleMatched: boolean;
  readonly titleRanges?: readonly { readonly start: number; readonly end: number }[];
  readonly hits: readonly SessionMessageSearchMatchView[];
  readonly relevance: number;
  readonly score: number;
  readonly activityAt?: number;
}

export type FederatedSidebarSearchGroup =
  | { readonly kind: "local"; readonly key: string; readonly result: ConversationSearchResult }
  | { readonly kind: "remote"; readonly key: string; readonly result: RemoteMachineSearchResult };

type SidebarSearchOption = ConversationSearchOption | RemoteMachineSearchOption | PartnerSearchOption;
const SIDEBAR_MAIN_VIEW_OPTIONS = [
  { value: "text", label: "nav.viewText", Icon: AlignJustify },
  { value: "list", label: "nav.viewList", Icon: LayoutList }
] as const;
const SIDEBAR_PINNED_VIEW_OPTIONS = [
  ...SIDEBAR_MAIN_VIEW_OPTIONS,
  { value: "card", label: "nav.viewCard", Icon: LayoutGrid }
] as const;
const SIDEBAR_PINNED_PROJECT_PREFIX = "project:";
const SIDEBAR_PINNED_REMOTE_SESSION_PREFIX = "remote:";
type SidebarPinnedEntry =
  | { readonly kind: "session"; readonly id: string; readonly session: SessionView }
  | { readonly kind: "remoteSession"; readonly id: string; readonly cache: MachineCacheView; readonly session: MachineSessionCacheView }
  | { readonly kind: "project"; readonly id: string; readonly target: TargetView; readonly sessions: readonly SessionView[] };
type SidebarPinnedSessionEntry = Exclude<SidebarPinnedEntry, { readonly kind: "project" }>;
interface SidebarRemoteTaskEntry {
  readonly cache: MachineCacheView;
  readonly session: MachineSessionCacheView;
}

type SidebarInboxEntry =
  | { readonly kind: "local"; readonly source: InboxTaskSource<SessionView> }
  | { readonly kind: "remote"; readonly source: InboxTaskSource; readonly row: SidebarRemoteTaskEntry; readonly profile: ConnectionProfile;
      readonly offlineReady: boolean; readonly pending?: OfflineInboxEntry };

type SidebarRemoteInboxEntry = Extract<SidebarInboxEntry, { readonly kind: "remote" }>;

function remoteInboxRowKey({ profile, source: { session } }: SidebarRemoteInboxEntry): string {
  return JSON.stringify([remoteMachineProfileKey(profile), session.id, session.targetId, session.backendId, session.generation.toString()]);
}

interface RemoteScheduleShortcut {
  readonly name: string;
  readonly open: () => void;
}
type RemoteScheduleFor = (cache: MachineCacheView, session: MachineSessionCacheView) => RemoteScheduleShortcut | undefined;

type RemoteSearchLiveSource = Pick<NativeTaskStatusLiveSource, "profile" | "snapshot" | "epoch">;
type SearchInstallation = { readonly profileKey: string; readonly installationId: string };
type SearchSourceSelection = "list" | "all" | "ordinary" | "plugins" | SearchInstallation;

function pluginInstanceKey(instance: SidebarPluginInstance): string {
  return JSON.stringify([instance.profileScope, instance.installationId]);
}

function sidebarPluginInstance(source: SearchInstallation): SidebarPluginInstance {
  return { profileScope: JSON.stringify(source.profileKey), installationId: source.installationId };
}

function scopedSearchInstallations(key: string, local: boolean): SessionMessageSearchFiltersView["taskSource"] | false {
  const choices = JSON.parse(key) as SearchInstallation[];
  if (!choices.length) return false;
  const installations = local ? choices.map(({ installationId }) => ({ installationId })) : choices;
  return installations.length === 1 ? installations[0]! : { installations };
}

function searchInstallations(snapshot: AppSnapshot, profileKey: string, machineName?: string) {
  const names = new Map(snapshot.extensions.map(item => [item.id, item.name]));
  const choices = new Map<string, { readonly source: SearchInstallation; readonly label: string }>();
  for (const session of snapshot.sessions) {
    const source = session.taskSource;
    if (session.hidden || session.derivationOrigin?.sideChat || !source?.installationId || !source.extensionId) continue;
    if (choices.has(source.installationId)) continue;
    const name = names.get(source.extensionId) ?? source.extensionId;
    choices.set(source.installationId, {
      source: { profileKey, installationId: source.installationId },
      label: [name, machineName, source.installationId.slice(0, 8)].filter(Boolean).join(" · ")
    });
  }
  return [...choices.values()].sort((a, b) => a.label.localeCompare(b.label));
}
type SidebarRailPanelSection = "projects" | "dialogues";
type SidebarRailOpenSource = "keyboard" | "pointer" | "hover";
type SidebarRailProjectEntry =
  | { readonly kind: "local"; readonly id: string; readonly name: string; readonly target: TargetView; readonly sessions: readonly SessionView[] }
  | { readonly kind: "remote"; readonly id: string; readonly name: string; readonly cache: MachineCacheView; readonly sessions: readonly MachineSessionCacheView[] };
interface SidebarRailPanelAnchor {
  readonly right: number;
  readonly top: number;
}
interface SidebarRailPanelState {
  readonly section: SidebarRailPanelSection;
  readonly anchor: SidebarRailPanelAnchor;
  readonly trigger: HTMLButtonElement;
  readonly openedViaKeyboard: boolean;
  readonly projectId?: string;
  readonly projectAnchor?: SidebarRailPanelAnchor;
  readonly projectOpenedViaKeyboard?: boolean;
}
interface SidebarRailPreviewState {
  readonly entry: SidebarPinnedSessionEntry;
  readonly anchor: SidebarRailPanelAnchor;
  readonly location: string;
}
interface SidebarProjectActions {
  readonly projectArtwork?: ProjectArtworkSource;
  readonly allSessions: readonly SessionView[];
  readonly showArchived: boolean;
  readonly onEditTarget: (target: TargetView) => void;
  readonly onNewTaskInTarget?: (target: TargetView) => void;
  readonly onRenameTarget?: (target: TargetView, name: string) => void;
  readonly onPinTarget: (target: TargetView) => void;
  readonly onSearchTarget: (target: TargetView) => void;
  readonly onSearchDialogues: () => void;
  readonly dialogueBatch: TaskBatchSelection;
  readonly onCopyTargetLink?: (target: TargetView) => void;
  readonly onRemoveTarget?: (target: TargetView, confirm: HTMLElement, returnFocus: HTMLElement | null, archive?: GetProjectArchivePreviewResponse) => void;
  readonly getProjectArchivePreview?: (targetId: string, signal: AbortSignal) => Promise<GetProjectArchivePreviewResponse>;
  readonly onTaskBatch?: (selection: TaskBatchSelection) => void;
}
const SIDEBAR_SESSION_IDENTITY_OPTIONS = [
  { value: "project", label: "nav.sessionInfoProject", Icon: FolderOpen },
  { value: "projectName", label: "nav.sessionInfoProjectName", Icon: FolderKanban },
  { value: "backend", label: "nav.sessionInfoBackend", Icon: Terminal },
  { value: "automation", label: "nav.sessionInfoAutomation", Icon: CalendarClock },
  { value: "teammate", label: "nav.sessionInfoTeammate", Icon: Bot },
  { value: "remote", label: "nav.sessionInfoRemote", Icon: Laptop }
] as const;
const SIDEBAR_SESSION_INFO_OPTIONS = [
  ...SIDEBAR_SESSION_IDENTITY_OPTIONS,
  { value: "time", label: "nav.sessionInfoTime", Icon: Clock },
  { value: "pr", label: "nav.sessionInfoPullRequest", Icon: GitPullRequest },
  { value: "worktree", label: "nav.sessionInfoWorktree", Icon: Folders },
  { value: "tokens", label: "nav.sessionInfoTokens", Icon: Coins },
  { value: "cost", label: "nav.sessionInfoCost", Icon: Wallet }
] as const;
type SidebarIdentityOption = typeof SIDEBAR_SESSION_IDENTITY_OPTIONS[number];
type SidebarIdentityPiece = { readonly option: SidebarIdentityOption; readonly text: string };

function sidebarIdentityPieces(fields: readonly SidebarSessionInfoField[], values: Partial<Record<SidebarIdentityOption["value"], string | undefined>>): SidebarIdentityPiece[] {
  return fields.flatMap(field => {
    const option = SIDEBAR_SESSION_IDENTITY_OPTIONS.find(candidate => candidate.value === field);
    const text = option && values[option.value];
    return option && text ? [{ option, text }] : [];
  });
}

function SidebarIdentityMarks({ pieces, t }: { readonly pieces: readonly SidebarIdentityPiece[]; readonly t: Translator }): JSX.Element {
  return <>{pieces.map(({ option, text }) => <span key={option.value} className="session-row__identity" data-task-identity={option.value}
    aria-hidden="true" title={t(option.label) === text ? text : `${t(option.label)} · ${text}`}>
    {option.value === "projectName" ? text : <option.Icon aria-hidden="true" />}
  </span>)}</>;
}
export interface SidebarProps {
  readonly appShortcutOverrides?: SidebarFrameProps["appShortcutOverrides"];
  readonly projectNavigationRef?: RefObject<PaletteProjectNavigation | null>;
  readonly renderTaskPalette?: (scope: PaletteTaskScope, navigation: PaletteProjectNavigation) => ReactNode;
  readonly groupNavigation?: (partners: ReactNode) => ReactNode;
  readonly partnerController?: AppController;
  readonly snapshot: AppSnapshot;
  readonly pairedDraftSessionIds?: ReadonlySet<string>;
  readonly activeSessionId?: string;
  readonly viewedAttentionSessionId?: string;
  readonly route: AppRoute;
  readonly locale: string;
  readonly messageSearchSort: ConversationSearchSort;
  readonly sidebarOwnerId: string;
  readonly sidebarDisplayPreferences: SidebarDisplayPreferences;
  readonly sidebarOwnerLayouts: SidebarOwnerLayouts;
  readonly open: boolean;
  readonly mode: NavigationMode;
  readonly width: number;
  readonly searchInputRef: RefObject<HTMLInputElement | null>;
  readonly t: Translator;
  readonly probeRuntimeActivity: () => Promise<boolean>;
  readonly onNavigate: (route: AppRoute) => void;
  readonly onNewTask: () => void;
  readonly onNewTaskInTarget?: (target: TargetView) => void;
  readonly onNewDialogue?: (backendId: string) => void;
  readonly onRename: (session: SessionView, name: string) => void;
  readonly onSuggestTitle?: (session: SessionView, signal: AbortSignal) => Promise<SessionTitleSuggestionView>;
  readonly titleSuggestionOwnerKey?: string;
  readonly onToggleTaskTag?: (session: SessionView, tagId: string, attached: boolean) => void;
  readonly onManageTaskTags?: (session: SessionView) => void;
  readonly onPin: (session: SessionView) => void;
  readonly onPinTarget: (target: TargetView) => void;
  readonly onRenameTarget?: (target: TargetView, name: string) => void;
  readonly onRemoveTarget?: (target: TargetView, archive?: GetProjectArchivePreviewResponse) => void;
  readonly getProjectArchivePreview?: SidebarProjectActions["getProjectArchivePreview"];
  readonly projectArtwork?: ProjectArtworkSource;
  readonly onTaskBatch?: (selection: TaskBatchSelection) => void;
  readonly onCopyTargetLink?: (target: TargetView) => void;
  readonly onArchive: (session: SessionView) => void;
  readonly onMarkUnread?: (session: SessionView) => void;
  readonly onSnooze?: (session: SessionView) => void;
  readonly onPrefetchRemoval?: (session: SessionView) => void;
  readonly onDelete: (session: SessionView) => void;
  readonly onRunSchedule?: (schedule: ScheduleView) => Promise<void>;
  readonly onToggleSchedule?: (schedule: ScheduleView) => Promise<void>;
  readonly onPreviewScheduleDeletion?: (schedule: ScheduleView) => Promise<ScheduleDeletionPreview>;
  readonly onDeleteSchedule?: (schedule: ScheduleView, disposition: GeneratedSessionDisposition) => Promise<void>;
  readonly selectionPending?: boolean;
  readonly onBulkDelete?: (sessions: readonly SessionView[], onSettled: (released: ReadonlySet<string>) => void) => void;
  readonly onCopyTaskLink?: (session: SessionView, profileId?: string) => void;
  readonly onExportPortableSession?: (session: SessionView) => void;
  readonly onSplitSession?: (session: SessionView, side: "right" | "bottom") => void;
  readonly onOpenSessionWindow?: (
    session: SessionView,
    options?: {
      readonly profileId?: string;
      readonly messageEventId?: string;
      readonly messageId?: string;
    }
  ) => void;
  readonly onNotice?: (message: string) => void;
  readonly movingSessionProjectIds?: ReadonlySet<string>;
  readonly onMoveSessionProject?: (session: SessionView, placement: SessionProjectNavigationPlacement) => void;
  readonly onCopyToAnotherNode?: (session: SessionView) => void;
  readonly onOpenProjectSettings?: (projectId: string) => void;
  readonly onSearchMessages: (
    query: string,
    semanticMode: "keyword" | "hybrid",
    filters: SessionMessageSearchFiltersView,
    signal: AbortSignal
  ) => Promise<readonly SessionMessageSearchMatchView[] | { readonly matches: readonly SessionMessageSearchMatchView[]; readonly poolCapped?: boolean }>;
  readonly onSearchRemoteMessages?: (
    query: string,
    semanticMode: "keyword" | "hybrid",
    filters: SessionMessageSearchFiltersView,
    signal: AbortSignal,
    projects?: readonly RemoteSessionMessageSearchProject[] | "pinned"
  ) => Promise<readonly FederatedSessionMessageSearchOutcome[]>;
  readonly onMessageSearchSortChange: (sort: ConversationSearchSort) => void;
  readonly onSidebarDisplayPreferencesChange: (patch: Partial<SidebarDisplayPreferences>) => void;
  readonly onSidebarOwnerLayoutChange: (patch: Partial<SidebarOwnerLayout>) => void;
  readonly projectedInboxSessions?: readonly SessionView[];
  readonly onCompleteInboxTask?: (session: SessionView, subscribed: boolean, observedAt: number) => void;
  readonly inboxOffline?: { readonly entries: readonly OfflineInboxEntry[]; cancel(operationId: string): void };
  readonly onOpenMessageMatch: (match: SessionMessageSearchMatchView) => void;
  readonly onClose: () => void;
  readonly onHide: () => void;
  readonly onCollapse: () => void;
  readonly onExpand: () => void;
  readonly onResizePointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
  readonly onResizePointerMove: (event: ReactPointerEvent<HTMLDivElement>) => void;
  readonly onResizePointerUp: (event: ReactPointerEvent<HTMLDivElement>) => void;
  readonly onResizePointerCancel: (event: ReactPointerEvent<HTMLDivElement>) => void;
  readonly onResizeKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  readonly onResetWidth: () => void;
  readonly onDisconnect: () => void;
  readonly machineControl?: {
    readonly remoteDesktops?: readonly { readonly deviceId: string; readonly name: string; readonly enabled: boolean }[];
    readonly onRemoteDesktop?: (deviceId: string) => void;
    readonly profiles: readonly ConnectionProfile[];
    readonly activeProfile: ConnectionProfile;
    readonly presenceByProfile: Readonly<Record<string, MachinePresenceView>>;
    readonly caches: readonly MachineCacheView[];
    readonly liveProjectSources?: readonly RemoteSearchLiveSource[];
    readonly selection: MachineSelection;
    readonly onSelectionChange: (selection: MachineSelection) => void;
    readonly onRefresh: () => void;
    readonly onSwitch: (profile: ConnectionProfile) => void;
    readonly onRepair?: (profile: ConnectionProfile) => void;
    readonly onOpenCachedSession: (profileId: string, sessionId: string, openAtLatest?: true) => void;
    readonly onOpenMessageMatch: (profileId: string, match: SessionMessageSearchMatchView) => void;
    readonly onReadSession?: (profileId: string, sessionId: string, signal?: AbortSignal) => Promise<SessionView | undefined>;
    readonly onRenameSession?: (profileId: string, sessionId: string, name: string) => Promise<void>;
    readonly onMarkSessionUnread?: (profileId: string, session: SessionView) => Promise<void>;
    readonly onPinSession?: (profileId: string, sessionId: string, pinned: boolean) => Promise<void>;
    readonly onArchiveSession?: (profileId: string, sessionId: string, archived: boolean) => Promise<void>;
    readonly onInboxChoice?: (profile: ConnectionProfile, source: InboxTaskSource, choice: RemoteInboxChoice) => void;
    readonly inboxEntries?: (profile: ConnectionProfile) => readonly OfflineInboxEntry[] | undefined;
    readonly onCancelInboxChoice?: (profile: ConnectionProfile, operationId: string) => void;
    readonly onDeleteSession?: (profileId: string, sessionId: string, deleteNative?: boolean) => Promise<void>;
  };
}

interface DeleteScheduleRequest {
  readonly schedule: ScheduleView;
}

export function Sidebar(props: SidebarProps): JSX.Element {
  const profile = props.machineControl?.activeProfile;
  const diagnosticOwner = useMemo(() => sidebarDiagnosticOwner(profile), [profile]);
  const createTask = (): void => { props.onNewTask(); props.onClose(); };
  return <SidebarFrameShell
    server={props.snapshot.server}
    appShortcutOverrides={props.appShortcutOverrides}
    probeRuntimeActivity={props.probeRuntimeActivity}
    open={props.open}
    mode={props.mode}
    width={props.width}
    t={props.t}
    onHome={() => { props.onNavigate({ kind: "session" }); props.onClose(); }}
    onNewTask={createTask}
    onCloseDrawer={props.onClose}
    onCollapse={props.onCollapse}
    onResizePointerDown={props.onResizePointerDown}
    onResizePointerMove={props.onResizePointerMove}
    onResizePointerUp={props.onResizePointerUp}
    onResizePointerCancel={props.onResizePointerCancel}
    onResizeKeyDown={props.onResizeKeyDown}
    onResetWidth={props.onResetWidth}
    onDisconnect={props.onDisconnect}
  >{(root, rail) => {
    const recovery = {
      root, rail, t: props.t, diagnosticOwner,
      resetKey: JSON.stringify([props.sidebarOwnerId, props.machineControl?.activeProfile.id, props.snapshot.generation.toString()])
    };
    return <SidebarErrorBoundary {...recovery} onExpand={props.onExpand}>
      <SidebarContent {...props} recovery={recovery} createTask={createTask} />
    </SidebarErrorBoundary>;
  }}</SidebarFrameShell>;
}

function SidebarContent(props: SidebarProps & { readonly recovery: SidebarRecovery; readonly createTask: () => void }): JSX.Element {
  const { snapshot, route, activeSessionId, t } = props;
  const inboxSessions = props.projectedInboxSessions ?? snapshot.sessions;
  const localInboxSources = useMemo(() => liveInboxSources({ ...snapshot, sessions: inboxSessions }),
    [inboxSessions, snapshot.schedules, snapshot.interactions, snapshot.inputHandoffs, snapshot.targets]);
  const activeCollaborationLeadSessionIds = useActiveCollaborationLeads();
  const visibleTargets = useMemo(() => snapshot.targets.filter((target) => !target.archived), [snapshot.targets]);
  const sidebarExtensions = useMemo(() => snapshot.extensions.filter((extension) => extension.installed
    && extension.enabled
    && extension.sidebarSupported
    && extension.sidebarVisible
    && (extension.setup.state === "ready" || extension.setup.state === "notRequired")), [snapshot.extensions]);
  const hiddenProjectIds = useMemo(() => new Set(snapshot.targets.filter((target) => target.archived).map((target) => target.id)), [snapshot.targets]);
  const navigateAndClose = (nextRoute: AppRoute): void => {
    props.onNavigate(nextRoute);
    props.onClose();
  };
  const openScheduleAndClose = (schedule: ScheduleView): void => {
    const profile = props.machineControl?.activeProfile;
    navigateAndClose({ kind: "schedules", scheduleId: schedule.id,
      ...(profile === undefined ? {} : { profileId: profile.id, serverId: profile.serverId }) });
  };
  const liveProjectSources = props.machineControl?.liveProjectSources;
  const remoteSchedules = useMemo(() => new Map(liveProjectSources?.map(({ profile, snapshot }) => {
    const schedules = new Map(snapshot.schedules.map(schedule => [schedule.id, schedule]));
    const bySession = new Map<string, ScheduleView>();
    for (const session of snapshot.sessions) {
      if (session.hidden || session.automationOrigin === undefined) continue;
      const schedule = schedules.get(session.automationOrigin.scheduleId);
      if (schedule !== undefined) bySession.set(session.id, schedule);
    }
    return [profile.id, { profile, bySession }] as const;
  })), [liveProjectSources]);
  const remoteScheduleFor: RemoteScheduleFor = (cache, session) => {
    if (props.machineControl?.presenceByProfile[cache.profileId] !== "online") return undefined;
    const source = remoteSchedules.get(cache.profileId);
    if (source === undefined || source.profile.serverId !== cache.serverId
      || (cache.deviceId !== undefined && source.profile.deviceId !== cache.deviceId)) return undefined;
    const schedule = source.bySession.get(session.id);
    if (schedule === undefined) return undefined;
    return { name: schedule.name, open: () => navigateAndClose({ kind: "schedules", scheduleId: schedule.id,
      profileId: source.profile.id, serverId: source.profile.serverId }) };
  };
  const [query, setQuery] = useState("");
  const [extensionPlacementMenu, setExtensionPlacementMenu] = useState<{ readonly extensionId: string; readonly x: number; readonly y: number; readonly owner?: string }>();
  const ownerLayout = sidebarOwnerLayoutFor(props.sidebarOwnerLayouts, props.sidebarOwnerId);
  const sidebarLayout = useMemo<SidebarLayout>(() => ({
    ...props.sidebarDisplayPreferences,
    ...ownerLayout
  }), [ownerLayout, props.sidebarDisplayPreferences]);
  const inboxMode = sidebarLayout.listMode === "inbox";
  const [remoteSnoozeKey, setRemoteSnoozeKey] = useState<{ readonly owner: string | undefined; readonly row: string }>();
  const listLayout: SidebarLayout = inboxMode ? { ...sidebarLayout, status: "active",
    backendId: "all", lastActivity: "all", projectFilter: "all", taskSource: undefined, hideEmptyProjects: false, hideScheduledTasks: false, hideMessagingTasks: false,
    hideTaskCreated: false, creators: undefined,
    ...sidebarLayout.inboxDisplayFilters, ...sidebarLayout.inboxSourceFilters } : sidebarLayout;
  const updateListDisplayFilters = (patch: Partial<SidebarListDisplayFilters>): void => {
    props.onSidebarDisplayPreferencesChange(inboxMode ? { inboxDisplayFilters: patch } : patch);
  };
  const updateListSourceFilters = (patch: Partial<SidebarListSourceFilters>): void => {
    props.onSidebarOwnerLayoutChange(inboxMode ? { inboxSourceFilters: patch } : patch);
  };
  const showArchived = sidebarLayout.status === "archived";
  const [messageMatches, setMessageMatches] = useState<readonly SessionMessageSearchMatchView[]>([]);
  const [localPoolCapped, setLocalPoolCapped] = useState(false);
  const [remoteMessagePages, setRemoteMessagePages] = useState<readonly FederatedSessionMessageSearchPage[]>([]);
  const [messageSearchLoading, setMessageSearchLoading] = useState(false);
  const [remoteMessageSearchLoading, setRemoteMessageSearchLoading] = useState(false);
  const [messageSearchError, setMessageSearchError] = useState<string>();
  const [remoteMessageSearchError, setRemoteMessageSearchError] = useState<string>();
  const [menuMatchAll, setMenuMatchAll] = useState(false);
  const [messageSearchStatus, setMessageSearchStatus] = useState<ConversationSearchStatusFilter>("all");
  const [messageSearchSource, setMessageSearchSource] = useState<SearchSourceSelection>("list");
  const [messageSearchBackendId, setMessageSearchBackendId] = useState<string | "all">("all");
  const [messageSearchLastActivity, setMessageSearchLastActivity] = useState<ConversationSearchLastActivityFilter>("all");
  const [messageSearchProjects, setMessageSearchProjects] = useState<readonly RemoteSessionMessageSearchProject[] | "all" | "pinned">("all");
  const [messageSearchOwnerId, setMessageSearchOwnerId] = useState(props.sidebarOwnerId);
  const [searchLock, setSearchLock] = useState<
    { readonly kind: "project"; readonly id: string } | { readonly kind: "dialogue"; readonly ids: ReadonlySet<string> }
  >();
  const lockedSearchTargetId = searchLock?.kind === "project" ? searchLock.id : undefined;
  const searchingDialogues = searchLock?.kind === "dialogue";
  const [activeSearchOptionKey, setActiveSearchOptionKey] = useState<string>();
  const [expandedSearchSessions, setExpandedSearchSessions] = useState<ReadonlySet<string>>(() => new Set());
  const [sidebarNotice, setSidebarNotice] = useState<string>();
  const [remoteSearchPatches, setRemoteSearchPatches] = useState<ReadonlyMap<string, Partial<MachineSessionCacheView>>>(() => new Map());
  const [remoteDeletedKeys, setRemoteDeletedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [railSearchOpen, setRailSearchOpen] = useState(false);
  const [railSearchDragging, setRailSearchDragging] = useState(false);
  const messageSearchGenerationRef = useRef(0);
  const remoteMessageSearchGenerationRef = useRef(0);
  const searchFilterRef = useRef<HTMLDetailsElement>(null);
  const railSearchFilterRef = useRef<HTMLDetailsElement>(null);
  const railSearchButtonRef = useRef<HTMLButtonElement>(null);
  const railSearchInputRef = useRef<HTMLInputElement>(null);
  const railDragFrameRef = useRef<number | undefined>(undefined);
  const sessionListRef = useRef<HTMLElement>(null);
  const scrollBeforeSearchRef = useRef<{ readonly ownerKey: string; readonly top: number }>(undefined);
  const projectRemovalFocusRef = useRef<{
    readonly targetId: string;
    readonly ownerId: string;
    readonly profileId: string | undefined;
    readonly generation: AppSnapshot["generation"];
    readonly mode: NavigationMode;
    readonly complete: () => void;
    readonly cancel: () => void;
  } | undefined>(undefined);
  const [listSettingsContextMenuRequest, setListSettingsContextMenuRequest] = useState<SidebarListContextMenuRequest>();
  const [selectedSessionIds, setSelectedSessionIds] = useState<ReadonlySet<string>>(() => new Set());
  const sessionSelectionOwnerKey = JSON.stringify([
    props.sidebarOwnerId,
    props.machineControl?.activeProfile.id ?? ""
  ]);
  const sessionSelectionOwnerRef = useRef(sessionSelectionOwnerKey);
  const [deleteSchedule, setDeleteSchedule] = useState<DeleteScheduleRequest>();
  const [deleteScheduleDisposition, setDeleteScheduleDisposition] = useState<GeneratedSessionDisposition>("keep");
  const [deleteSchedulePending, setDeleteSchedulePending] = useState(false);
  const [deleteSchedulePreview, setDeleteSchedulePreview] = useState<ScheduleDeletionPreview>();
  const [deleteSchedulePreviewError, setDeleteSchedulePreviewError] = useState<string>();
  const [deleteScheduleOperationError, setDeleteScheduleOperationError] = useState<string>();
  const deleteSchedulePreviewGenerationRef = useRef(0);
  const [collapsedDeviceSections, setCollapsedDeviceSections] = useState<ReadonlySet<string>>(() => new Set());
  const [scheduleGroupFoldIntent, setScheduleGroupFoldIntent] = useState<{ readonly revision: number; readonly collapsed: boolean }>();
  const [railPanel, setRailPanel] = useState<SidebarRailPanelState>();
  const [showAllRailProjects, setShowAllRailProjects] = useState(false);
  const [railPreview, setRailPreview] = useState<SidebarRailPreviewState>();
  const [, setScheduleGroupExpansionRevision] = useState(0);
  const railCloseTimerRef = useRef<number | undefined>(undefined);
  const railProjectCloseTimerRef = useRef<number | undefined>(undefined);
  const railKeyboardReturnRef = useRef<HTMLButtonElement | undefined>(undefined);
  const selectionAnchorRef = useRef<string | undefined>(undefined);
  const searchMessagesRef = useRef(props.onSearchMessages);
  searchMessagesRef.current = props.onSearchMessages;
  const searchRemoteMessagesRef = useRef(props.onSearchRemoteMessages);
  searchRemoteMessagesRef.current = props.onSearchRemoteMessages;
  const collapsedTargets = useMemo(() => new Set(sidebarLayout.collapsedProjectIds), [sidebarLayout.collapsedProjectIds]);
  const targetNamesById = useMemo(() => new Map(snapshot.targets.map((target) => [target.id, target.name])), [snapshot.targets]);
  const backendNamesById = useMemo(() => new Map(snapshot.backends.map((backend) => [backend.id, backend.name])), [snapshot.backends]);
  const schedulesBySession = useMemo(() => new Map(snapshot.schedules.flatMap(schedule => schedule.sessionId === undefined
    ? [] : [[schedule.sessionId, schedule.name] as const])), [snapshot.schedules]);
  const workspacePathsByTargetId = useMemo(() => projectWorkspacePaths(snapshot), [snapshot.targets, snapshot.workspaces]);
  const projectNameFor = useCallback((session: SessionView): string | undefined => {
    const projectId = sidebarNavigationProjectId(session, hiddenProjectIds);
    return projectId === undefined ? undefined : targetNamesById.get(projectId);
  }, [hiddenProjectIds, targetNamesById]);
  const environmentNameFor = useCallback((session: SessionView): string => backendNamesById.get(session.backendId) ?? session.backendId, [backendNamesById]);
  const automationNameFor = (session: SessionView): string | undefined => session.automationOrigin?.scheduleName
    ?? schedulesBySession.get(session.id) ?? (session.automationOrigin?.scheduleId ? t("nav.sessionInfoAutomation") : undefined);
  const workspacePathFor = useCallback((target: TargetView): string => target.remoteWorkspace?.workspaceRoot
    ?? workspacePathsByTargetId.get(target.id)
    ?? target.workspaceName, [workspacePathsByTargetId]);
  const pinnedProjectNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const target of snapshot.targets) counts.set(target.name, (counts.get(target.name) ?? 0) + 1);
    return new Map(snapshot.targets.map(target => [target.id, (counts.get(target.name) ?? 0) > 1
      ? `${target.name} (${workspacePathFor(target)})` : target.name]));
  }, [snapshot.targets, workspacePathFor]);
  const pinnedProjectNameFor = (session: SessionView): string => session.projectId === undefined ? t("nav.dialogue")
    : pinnedProjectNames.get(session.projectId) ?? t("session.noProjectsAvailable");
  const currentSearchProfileId = props.machineControl?.activeProfile.id ?? "local";
  const localSearchProfileKey = props.machineControl === undefined ? props.sidebarOwnerId : remoteMachineProfileKey(props.machineControl.activeProfile);
  const currentMachineIncluded = props.machineControl === undefined
    || props.machineControl.selection === "all"
    || props.machineControl.selection.includes(props.machineControl.activeProfile.id);
  useLayoutEffect(() => {
    const request = projectRemovalFocusRef.current;
    if (request === undefined) return;
    if (!props.open || !currentMachineIncluded || request.ownerId !== props.sidebarOwnerId
      || request.profileId !== props.machineControl?.activeProfile.id || request.generation !== snapshot.generation
      || request.mode !== props.mode) request.cancel();
    else if (hiddenProjectIds.has(request.targetId)) request.complete();
  }, [currentMachineIncluded, hiddenProjectIds, props.machineControl?.activeProfile.id, props.mode, props.open, props.sidebarOwnerId, snapshot.generation]);
  useLayoutEffect(() => () => projectRemovalFocusRef.current?.cancel(), []);
  const lockedSearchTarget = searchingDialogues ? { name: t("nav.dialogue") }
    : lockedSearchTargetId === undefined ? undefined : snapshot.targets.find((target) =>
    target.id === lockedSearchTargetId && !target.archived);
  const searchContextAvailable = messageSearchOwnerId === props.sidebarOwnerId
    && (searchLock === undefined || (lockedSearchTarget !== undefined && currentMachineIncluded));
  const normalizedQuery = searchContextAvailable ? query.trim().toLocaleLowerCase() : "";
  const parsedUserQuery = useMemo(() => parseConversationSearchQuery(query), [query]);
  const effectiveMatchAll = menuMatchAll || parsedUserQuery.all;
  const requestQuery = useMemo(() => {
    if (!searchContextAvailable) return "";
    const trimmed = query.trim();
    if (trimmed === "") return "";
    return effectiveMatchAll ? setConversationSearchAll(trimmed, true) : trimmed;
  }, [effectiveMatchAll, query, searchContextAvailable]);
  const parsedRequestQuery = useMemo(() => parseConversationSearchQuery(requestQuery), [requestQuery]);
  const notifySidebar = useCallback((message: string): void => {
    setSidebarNotice(message);
    props.onNotice?.(message);
  }, [props.onNotice]);
  const searchSessions = useMemo(() => sessionsForSidebarStatus(snapshot.sessions, "all", "search"), [snapshot.sessions]);
  const navigationSessions = useMemo(() => searchSessions.filter(session => matchesTaskListStatus(session, "all", "list")), [searchSessions]);
  const localSearchProjectIds = useMemo(() => typeof messageSearchProjects === "string" ? "all" as const : messageSearchProjects
    .filter((project) => project.profileKey === localSearchProfileKey).map((project) => project.projectId), [localSearchProfileKey, messageSearchProjects]);
  // Navigation membership can change independently of the execution target.
  // A stable membership key avoids restarting searches for unrelated task updates.
  const dialogueActions = useMemo(() => {
    const dialogues = navigationSessions.filter(session => sidebarNavigationProjectId(session, hiddenProjectIds) === undefined);
    return groupSidebarScheduleSessions(dialogues, snapshot.schedules)
      .flatMap(entry => entry.kind === "session" ? [entry.session] : []);
  }, [navigationSessions, hiddenProjectIds, snapshot.schedules]);
  const scopedSearchIds = useMemo(() => {
    if (searchLock?.kind === "dialogue") {
      // Keep the original group's identities. Moving out retires a member,
      // and an empty group must never turn into an unrestricted body query.
      return new Set(dialogueActions.filter(session => searchLock.ids.has(session.id)).map(session => session.id));
    }
    return messageSearchProjects === "pinned" ? pinnedNavigationSessionIds(snapshot) : undefined;
  }, [dialogueActions, searchLock, messageSearchProjects, snapshot]);
  const localSearchSessions = useMemo(() => scopedSearchIds ? searchSessions.filter(session => scopedSearchIds.has(session.id)) : searchSessions, [scopedSearchIds, searchSessions]);
  const messageSearchSessionScopeKey = scopedSearchIds ? JSON.stringify([...scopedSearchIds].sort()) : localSearchProjectIds === "all" ? undefined : JSON.stringify(searchSessions
    .filter((session) => session.projectId !== undefined && localSearchProjectIds.includes(session.projectId))
    .map((session) => session.id).sort());
  const searchCurrentProject = scopedSearchIds ? scopedSearchIds.size > 0 : localSearchProjectIds === "all" || localSearchProjectIds.length > 0;
  const awaitingSessionIds = useMemo(
    () => liveAwaitingSessionIds(snapshot),
    [snapshot.sessions, snapshot.interactions, snapshot.inputHandoffs]
  );
  const { taskSource, hideScheduledTasks, hideMessagingTasks, hideTaskCreated, creators } = sidebarLayout;
  const sourceFilters = useMemo<SidebarSourceFilters>(() => ({ taskSource, hideScheduledTasks, hideMessagingTasks, hideTaskCreated, creators }),
    [taskSource, hideScheduledTasks, hideMessagingTasks, hideTaskCreated, creators]);
  const sourceFiltered = taskSource !== undefined || hideScheduledTasks === true || hideMessagingTasks === true
    || hideTaskCreated === true || creators !== undefined;
  const localProfile = props.machineControl?.activeProfile ?? props.partnerController?.state.activeProfile;
  const localCreatorScope = localProfile && savedConnectionProfileKey(localProfile);
  const listSessions = useMemo(() => {
    if (!currentMachineIncluded) return [];
    const candidates = sessionsForSidebarStatus(snapshot.sessions, sidebarLayout.status);
    const profileScope = JSON.stringify(localSearchProfileKey);
    return sourceFiltered ? candidates.filter(session => matchesListSource(session, sourceFilters, profileScope, localCreatorScope, awaitingSessionIds)) : candidates;
  }, [awaitingSessionIds, currentMachineIncluded, localCreatorScope, localSearchProfileKey, sidebarLayout.status, snapshot.sessions, sourceFiltered, sourceFilters]);
  const allRemoteMachineCaches = useMemo(() => {
    const machines = props.machineControl;
    if (!machines) return [];
    return selectedRemoteMachineCaches(machines.caches, machines.activeProfile.id, "all", machines.profiles).filter(cache => {
      const presence = machines.presenceByProfile[cache.profileId];
      return presence !== "accessDenied" && presence !== "identityMismatch";
    });
  }, [props.machineControl]);
  const machineSelection = props.machineControl?.selection;
  const remoteMachineCaches = useMemo(() => machineSelection === undefined || machineSelection === "all"
    ? allRemoteMachineCaches
    : allRemoteMachineCaches.filter((cache) => machineSelection.includes(cache.profileId)), [allRemoteMachineCaches, machineSelection]);
  const selectedRemoteProfiles = useMemo(() => props.machineControl === undefined
    ? []
    : props.machineControl.profiles.filter((profile) => profile.id !== props.machineControl!.activeProfile.id
      && (props.machineControl!.selection === "all" || props.machineControl!.selection.includes(profile.id))), [props.machineControl]);
  const remoteSearchScopes = useMemo(() => sidebarRemoteSearchScopes(
    selectedRemoteProfiles, remoteMachineCaches, props.machineControl?.presenceByProfile ?? {}, props.machineControl?.liveProjectSources ?? []
  ), [props.machineControl?.liveProjectSources, props.machineControl?.presenceByProfile, remoteMachineCaches, selectedRemoteProfiles]);
  const remoteSearchProjects = useMemo(() => remoteSearchScopes.flatMap(scope => scope.projects), [remoteSearchScopes]);
  // Only authenticated, current snapshots can identify an installation. Never
  // infer ownership from a title, an extension catalog or a cached task id.
  const searchSources = useMemo(() => [
    ...(currentMachineIncluded ? searchInstallations(snapshot, localSearchProfileKey, props.machineControl?.activeProfile.name) : []),
    ...selectedRemoteProfiles.flatMap(profile => {
      if (props.machineControl?.presenceByProfile[profile.id] !== "online") return [];
      const key = remoteMachineProfileKey(profile);
      const live = props.machineControl.liveProjectSources?.find(candidate => remoteMachineProfileKey(candidate.profile) === key);
      return live ? searchInstallations(live.snapshot, key, profile.name) : [];
    })
  ], [currentMachineIncluded, localSearchProfileKey, props.machineControl, selectedRemoteProfiles, snapshot]);
  const selectedInstallation = typeof messageSearchSource === "string" ? -1 : searchSources.findIndex(choice =>
    choice.source.profileKey === messageSearchSource.profileKey && choice.source.installationId === messageSearchSource.installationId);
  const installationAvailable = selectedInstallation >= 0;
  const inheritedSource = listLayout.taskSource;
  const inheritedLabel = inheritedSource === undefined ? t("nav.searchSourceAll")
    : inheritedSource === "ordinary" ? t("nav.searchSourceOrdinary")
      : inheritedSource === "plugins" ? t("nav.searchSourcePlugins")
        : t("nav.searchSourcesSelected", { count: inheritedSource.length });
  const sourceLabel = messageSearchSource === "list" ? inheritedLabel : messageSearchSource === "all" ? t("nav.searchSourceAll")
    : messageSearchSource === "ordinary" ? t("nav.searchSourceOrdinary")
      : messageSearchSource === "plugins" ? t("nav.searchSourcePlugins")
        : searchSources[selectedInstallation]?.label ?? t("nav.searchSourceUnavailable");
  // Follow the active list until the owner explicitly picks a search-only
  // override. Resolve saved identities against authenticated snapshots only.
  const sourceSelection = messageSearchSource === "list" ? inheritedSource : messageSearchSource;
  const sourceKeys = new Set(typeof inheritedSource === "object" ? inheritedSource.map(pluginInstanceKey) : []);
  const installations = messageSearchSource === "list" && sourceKeys.size
    ? searchSources.filter(({ source }) => sourceKeys.has(pluginInstanceKey(sidebarPluginInstance(source))))
      .map(({ source }) => source)
    : typeof messageSearchSource === "object" && installationAvailable ? [messageSearchSource] : [];
  // Do not restart the two search stages for unrelated snapshot updates.
  const localInstallationKey = JSON.stringify(installations.filter(item => item.profileKey === localSearchProfileKey));
  const remoteInstallationKey = JSON.stringify(installations.filter(item => item.profileKey !== localSearchProfileKey));
  const sourceMode = typeof sourceSelection === "object" ? "instances" : sourceSelection === "all" ? undefined : sourceSelection;
  const localTaskSource = useMemo(() => sourceMode === "instances" ? scopedSearchInstallations(localInstallationKey, true) : sourceMode,
    [localInstallationKey, sourceMode]);
  const remoteTaskSource = useMemo(() => searchingDialogues ? false : sourceMode === "instances" ? scopedSearchInstallations(remoteInstallationKey, false) : sourceMode,
    [searchingDialogues, remoteInstallationKey, sourceMode]);
  const selectedRemoteSearchProjects = useMemo(() => typeof messageSearchProjects === "string" ? undefined : remoteSearchProjects
    .filter(choice => messageSearchProjects.some(project => sameSearchProject(project, choice.project))), [messageSearchProjects, remoteSearchProjects]);
  const remotePinsOnly = messageSearchProjects === "pinned";
  const remoteProjectScopeKey = remotePinsOnly ? JSON.stringify(remoteSearchScopes.filter(scope => scope.epoch !== undefined && scope.pinned.size > 0)
    .map(scope => [scope.profileId, scope.epoch, [...scope.pinned].sort()])) : selectedRemoteSearchProjects === undefined ? undefined : JSON.stringify(selectedRemoteSearchProjects
    .filter(choice => choice.epoch !== undefined && choice.sessionIds.length > 0)
    .sort((left, right) => left.project.profileKey.localeCompare(right.project.profileKey) || left.project.projectId.localeCompare(right.project.projectId))
    .map(choice => ({ project: choice.project, epoch: choice.epoch, members: [...choice.sessionIds].sort() })));
  const remoteProjectMembers = useMemo(() => remotePinsOnly ? new Map(remoteSearchScopes.map(scope => [scope.profileId, scope.pinned])) : selectedRemoteSearchProjects === undefined ? undefined : new Map(selectedRemoteProfiles.map(profile => [
    profile.id, new Set(selectedRemoteSearchProjects.filter(choice => choice.profileId === profile.id).flatMap(choice => choice.sessionIds))
  ] as const)), [remotePinsOnly, remoteSearchScopes, selectedRemoteProfiles, selectedRemoteSearchProjects]);
  // Share the sidebar's selected scope without writing its query, starting message searches or opening a drawer.
  const paletteScope: PaletteTaskScope = (profile, source) => {
    const local = profile.id === currentSearchProfileId;
    const taskSource = local ? localTaskSource : remoteTaskSource;
    if (!searchContextAvailable || taskSource === false
      || local && (!currentMachineIncluded || !searchCurrentProject)
      || !local && (searchLock !== undefined || sidebarLayout.projectFilter !== "all")) return [];
    const now = Date.now();
    const cutoff = sidebarLastActivityCutoff(messageSearchLastActivity, now);
    // The palette owns its status tabs. Keep its other filters and the ordinary task-list boundary.
    const candidates = sessionsForSidebarStatus(local ? localSearchSessions : source.sessions, "all", "list");
    return filterSidebarSessions(candidates, sidebarLayout, now, hiddenProjectIds).filter(session => {
      if (!matchesSearchTaskSource(session, taskSource, local ? undefined : remoteMachineProfileKey(profile))
        || messageSearchBackendId !== "all" && session.backendId !== messageSearchBackendId
        || cutoff !== undefined && session.updatedAt < cutoff) return false;
      if (local) return localSearchProjectIds === "all" || session.projectId !== undefined && localSearchProjectIds.includes(session.projectId);
      return !remoteDeletedKeys.has(federatedSessionSearchKey(profile.id, session.id))
        && (remoteProjectMembers === undefined || remoteProjectMembers.get(profile.id)?.has(session.id) === true);
    });
  };
  const sidebarBackends = useMemo(() => new Set(taskBackendIds(sidebarLayout.backendId)), [sidebarLayout.backendId]);
  const inboxBackends = new Set(taskBackendIds(listLayout.backendId));
  // Unknown origin remains browsable under a negative source filter. A
  // positive Backend match needs a cache from the chosen computer.
  const backendCaches = useMemo(() => {
    const profiles = new Map(selectedRemoteProfiles.map(profile => [profile.id, profile]));
    return new Set(remoteMachineCaches.filter(cache => {
      const profile = profiles.get(cache.profileId);
      return profile?.serverId === cache.serverId && profile.origin === cache.origin
        && (cache.deviceId === undefined || cache.deviceId === profile.deviceId);
    }));
  }, [remoteMachineCaches, selectedRemoteProfiles]);
  const filterBackends = useMemo(() => {
    const choices = new Map(backendNamesById);
    for (const cache of backendCaches) {
      for (const task of cache.sessions) {
        if (task.backendId && !choices.has(task.backendId)) choices.set(task.backendId, task.backendName || task.backendId);
      }
    }
    // A disconnected machine or a transiently empty catalog must not clear
    // an explicit filter. Keep unknown choices available for deselection.
    for (const id of taskBackendIds(listLayout.backendId)) if (!choices.has(id)) choices.set(id, id);
    return [...choices].map(([id, name]) => ({ id, name }));
  }, [backendCaches, backendNamesById, listLayout.backendId]);
  const remoteLastActivityCutoff = sidebarLastActivityCutoff(sidebarLayout.lastActivity, Date.now());
  const remoteMachineTaskEntries = useMemo(() => sidebarLayout.projectFilter !== "all" ? [] : remoteMachineCaches.flatMap((cache) => {
    if (sidebarBackends.size && !backendCaches.has(cache)) return [];
    const matchesSource = sourceFiltered ? remoteListSourceMatcher(cache, remoteSearchScopes.find(scope => scope.profileId === cache.profileId)?.liveForList, sourceFilters) : undefined;
    return cache.sessions
      .filter((session) => !sidebarTaskPinned(session) && remoteSessionMatchesSidebarStatus(session, sidebarLayout.status)
        && (matchesSource === undefined || matchesSource(session))
        && (!sidebarBackends.size || !!session.backendId && sidebarBackends.has(session.backendId))
        && (remoteLastActivityCutoff === undefined || session.lastActivityAt >= remoteLastActivityCutoff))
      .map((session) => ({ cache, session }));
  }), [backendCaches, remoteMachineCaches, remoteSearchScopes, remoteLastActivityCutoff, sidebarBackends, sidebarLayout.projectFilter, sidebarLayout.status, sourceFiltered, sourceFilters]);
  const inboxRemoteEntries = inboxMode && listLayout.projectFilter === "all" ? remoteMachineCaches.flatMap(cache => {
    const profile = selectedRemoteProfiles.find(item => item.id === cache.profileId);
    const presence = props.machineControl?.presenceByProfile[cache.profileId];
    if (!profile || presence === "accessDenied" || presence === "identityMismatch") return [];
    const entries = props.machineControl?.inboxEntries?.(profile);
    const offlineReady = presence === "offline" && entries !== undefined;
    const ownsSource = remoteListSourceMatcher(cache, remoteSearchScopes.find(scope => scope.profileId === cache.profileId)?.liveForList, listLayout);
    const rows = new Map(cache.sessions.map(session => [session.id, session]));
    const cutoff = sidebarLastActivityCutoff(listLayout.lastActivity, Date.now());
    return (cachedInboxSources(profile, [cache]) ?? []).flatMap<SidebarRemoteInboxEntry>(source => {
      const session = rows.get(source.session.id);
      if (!session || !ownsSource(session) || inboxBackends.size && (!session.backendId || !inboxBackends.has(session.backendId))
        || cutoff !== undefined && session.lastActivityAt < cutoff) return [];
      const pending = entries && findOfflineInboxEntry(source.session, entries);
      const retained = pending?.choice === "complete" && (source.session.pinned || source.subscribed || source.session.inboxCompletion?.keepOpen);
      const task = projectOfflineInboxChoice(source.session, offlineReady && !retained ? pending : undefined);
      return [{ kind: "remote", source: { ...source, session: task }, profile, offlineReady, pending,
        row: { cache, session: task === source.session ? session : { ...session, archived: task.archived, pinned: task.pinned } } }];
    });
  }) : [];
  const remoteSnooze = remoteSnoozeKey?.owner === props.sidebarOwnerId && inboxRemoteEntries.find(entry =>
    remoteInboxRowKey(entry) === remoteSnoozeKey?.row && !entry.source.session.archived && !!entry.source.session.inboxSnoozeAllowed
    && !entry.pending && (entry.offlineReady || props.machineControl?.presenceByProfile[entry.profile.id] === "online"));
  useEffect(() => { if (remoteSnoozeKey && !remoteSnooze) setRemoteSnoozeKey(undefined); }, [remoteSnoozeKey, remoteSnooze]);
  const chooseRemoteInbox = (entry: SidebarRemoteInboxEntry, choice: RemoteInboxChoice): void => {
    props.machineControl?.onInboxChoice?.(entry.profile, entry.source, choice);
  };
  const inboxNow = useTaskSnoozeClock([...inboxSessions, ...inboxRemoteEntries.map(entry => entry.source.session)]);
  const unreadInbox = localInboxSources.some(source => {
    const { unread, awaiting } = inboxSignalsAt(source, inboxNow);
    return unread && !awaiting && !source.teammate && inboxSectionForSource(source, inboxNow) === "inbox";
  });
  const inboxGroups = new Map<TaskInboxSection, SidebarInboxEntry[]>(taskInboxSections.map(section => [section, []]));
  if (inboxMode) {
    const filteredLocal = new Set(currentMachineIncluded ? filterSidebarSessions(inboxSessions, listLayout, Date.now(), hiddenProjectIds)
      .filter(session => matchesListSource(session, listLayout, JSON.stringify(localSearchProfileKey), localCreatorScope, awaitingSessionIds)).map(session => session.id) : []);
    const inboxEntries: readonly SidebarInboxEntry[] = [
      ...localInboxSources.filter(source => filteredLocal.has(source.session.id)).map(source => ({ kind: "local" as const, source })),
      ...inboxRemoteEntries
    ];
    for (const entry of inboxEntries) {
      const section = inboxSectionForSource(entry.source, inboxNow);
      if (section !== undefined) inboxGroups.get(section)!.push(entry);
    }
    for (const [section, entries] of inboxGroups) entries.sort((left, right) => {
      const a = left.source.session, b = right.source.session;
      return (section === "snoozed" ? taskSnoozeDeadline(a.snooze) - taskSnoozeDeadline(b.snooze) : 0)
        || (section === "archived" ? (b.inboxCompletion?.handledAt ?? b.updatedAt) - (a.inboxCompletion?.handledAt ?? a.updatedAt) : 0)
        || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id);
    });
  }
  const remoteMessageSearchScopeKey = JSON.stringify([currentSearchProfileId, selectedRemoteProfiles.map((profile) => [
    profile.id, profile.serverId, profile.origin, profile.endpointPublicKey, profile.transportKind,
    props.machineControl?.presenceByProfile[profile.id] ?? "offline"
  ])]);
  const activeSession = activeSessionId === undefined
    ? undefined
    : snapshot.sessions.find((candidate) => candidate.id === activeSessionId);
  const [attentionClockRevision, setAttentionClockRevision] = useState(0);
  const priorityOwnerRef = useRef(props.sidebarOwnerId);
  const priorityStateRef = useRef(createSidebarViewedPriorityState());
  const attentionVisibilityStateRef = useRef(createSidebarDoneAttentionVisibilityState());
  if (priorityOwnerRef.current !== props.sidebarOwnerId) {
    priorityOwnerRef.current = props.sidebarOwnerId;
    priorityStateRef.current = createSidebarViewedPriorityState();
    attentionVisibilityStateRef.current = createSidebarDoneAttentionVisibilityState();
  }
  const attentionVisibility = reconcileSidebarDoneAttentionVisibility(
    attentionVisibilityStateRef.current,
    snapshot.sessions,
    sidebarMonotonicNowMs()
  );
  const priorityCaptureContext = {
    visibleDoneAttentionKeys: attentionVisibility.visibleAttentionKeys,
    awaitingSessionIds
  } satisfies Pick<SidebarPriorityContext, "visibleDoneAttentionKeys" | "awaitingSessionIds">;
  advanceSidebarViewedPriority(priorityStateRef.current, activeSession, Date.now(), priorityCaptureContext);
  const priorityContext: SidebarPriorityContext = {
    viewedSessionId: props.viewedAttentionSessionId,
    visibleDoneAttentionKeys: attentionVisibility.visibleAttentionKeys,
    awaitingSessionIds,
    activeCollaborationLeadSessionIds,
    heldPriorityRanks: priorityStateRef.current.heldPriorityRanks,
    recentlyViewedAtMs: priorityStateRef.current.recentlyViewedAtMs
  };
  const callbacks = sessionCallbacks(props, (session, modifiers) => {
    const sameOwner = sessionSelectionOwnerRef.current === sessionSelectionOwnerKey;
    if (!sameOwner) {
      sessionSelectionOwnerRef.current = sessionSelectionOwnerKey;
      selectionAnchorRef.current = undefined;
    }
    if (modifiers !== undefined && !modifiers.shiftKey && props.onOpenSessionWindow !== undefined) {
      const currentSelected = sameOwner ? selectedSessionIds : EMPTY_SESSION_ID_SET;
      if (modifiers.button === 1 || (currentSelected.size === 0 && isSidebarNewWindowActivation(modifiers))) {
        props.onOpenSessionWindow(session);
        return false;
      }
    }
    if (modifiers !== undefined && (modifiers.metaKey || modifiers.ctrlKey || modifiers.shiftKey)) {
      const visibleIds = visibleSidebarSessionIds(sessionListRef.current);
      if (modifiers.shiftKey) {
        const anchor = selectionAnchorRef.current !== undefined && visibleIds.includes(selectionAnchorRef.current)
          ? selectionAnchorRef.current
          : session.id;
        const anchorIndex = visibleIds.indexOf(anchor);
        const targetIndex = visibleIds.indexOf(session.id);
        const range = anchorIndex < 0 || targetIndex < 0
          ? [session.id]
          : visibleIds.slice(Math.min(anchorIndex, targetIndex), Math.max(anchorIndex, targetIndex) + 1);
        setSelectedSessionIds((current) => {
          const next = modifiers.metaKey || modifiers.ctrlKey
            ? new Set(sameOwner ? current : EMPTY_SESSION_ID_SET)
            : new Set<string>();
          for (const sessionId of range) next.add(sessionId);
          return next;
        });
        selectionAnchorRef.current ??= session.id;
        return false;
      }
      setSelectedSessionIds((current) => {
        const next = new Set(sameOwner ? current : EMPTY_SESSION_ID_SET);
        if (next.has(session.id)) next.delete(session.id);
        else next.add(session.id);
        return next;
      });
      selectionAnchorRef.current = session.id;
      return false;
    }
    if (sameOwner && selectedSessionIds.size > 0) setSelectedSessionIds(new Set());
    selectionAnchorRef.current = session.id;
    holdSidebarViewedPriorityRank(priorityStateRef.current, session, priorityCaptureContext);
    return true;
  }, sessionSelectionOwnerRef.current === sessionSelectionOwnerKey ? selectedSessionIds : EMPTY_SESSION_ID_SET);
  const browsableTargetIds = useMemo(() => new Set(snapshot.targets
    .filter((target) => snapshot.workspaces.some((workspace) => workspace.id === target.workspaceId)
      && snapshot.backends.find((backend) => backend.id === target.backendId)?.capabilities.get("workspace.files")?.supported === true)
    .map((target) => target.id)), [snapshot.backends, snapshot.targets, snapshot.workspaces]);
  const messageSearchActiveFilterCount = Number(effectiveMatchAll)
    + Number(messageSearchStatus !== "all")
    + Number(sourceMode !== undefined || messageSearchSource === "all" && inheritedSource !== undefined)
    + Number(messageSearchBackendId !== "all")
    + Number(messageSearchLastActivity !== "all")
    + Number(searchingDialogues || messageSearchProjects !== "all");
  const messageSearchFilterAria = t("nav.searchFilterAria", {
    source: sourceLabel,
    sort: t(props.messageSearchSort === "relevance"
      ? "nav.searchSortRelevance"
      : props.messageSearchSort === "activityDesc"
        ? "nav.searchSortNewest"
        : "nav.searchSortOldest"),
    status: t(messageSearchStatus === "active"
      ? "nav.searchStatusActive"
      : messageSearchStatus === "archived"
        ? "nav.searchStatusArchived"
        : "nav.searchStatusAll"),
    agent: messageSearchBackendId === "all"
      ? t("nav.searchAgentAll")
      : snapshot.backends.find((backend) => backend.id === messageSearchBackendId)?.name ?? messageSearchBackendId,
    lastActivity: t(messageSearchLastActivity === "1d"
      ? "nav.searchLastActivity1d"
      : messageSearchLastActivity === "3d"
        ? "nav.searchLastActivity3d"
        : messageSearchLastActivity === "7d"
          ? "nav.searchLastActivity7d"
          : messageSearchLastActivity === "30d"
            ? "nav.searchLastActivity30d"
            : "nav.searchLastActivityAll"),
    projects: searchingDialogues ? t("nav.dialogue") : messageSearchProjects === "all"
      ? t("nav.searchProjectsAll")
      : messageSearchProjects === "pinned" ? t("nav.pinned") : t("nav.searchProjectsSelected", { count: messageSearchProjects.length })
  });
  const localSearchCandidates = useMemo(() => normalizedQuery === "" || localTaskSource === false ? [] : projectConversationSearchResults(
    currentMachineIncluded ? localSearchSessions : [],
    visibleTargets,
    messageMatches,
    requestQuery,
    { kind: "owner" },
    props.messageSearchSort,
    Number.MAX_SAFE_INTEGER,
    {
      ...ALL_CONVERSATION_SEARCH_FILTERS,
      taskSource: localTaskSource,
      status: messageSearchStatus,
      backendId: messageSearchBackendId,
      lastActivity: messageSearchLastActivity,
      projectIds: localSearchProjectIds
    }
  ), [currentMachineIncluded, localSearchProjectIds, localTaskSource, messageMatches, messageSearchBackendId, messageSearchLastActivity, messageSearchStatus, normalizedQuery, props.messageSearchSort, requestQuery, localSearchSessions, visibleTargets]);
  const currentRemoteMessagePages = remoteMessagePages.every((page) => page.isCurrent())
    ? remoteMessagePages
    : remoteMessagePages.filter((page) => page.isCurrent());
  const remoteSearchCandidates = useMemo(() => normalizedQuery === "" || remoteTaskSource === false ? [] : projectRemoteMachineSearchResults(
    remoteMachineCaches,
    props.machineControl?.presenceByProfile ?? {},
    requestQuery,
    {
      status: messageSearchStatus,
      lastActivity: messageSearchLastActivity,
      backendFilterActive: messageSearchBackendId !== "all",
      taskSource: remoteTaskSource,
      projectFilterActive: messageSearchProjects !== "all",
      projectSessions: remoteProjectMembers,
      sort: props.messageSearchSort,
      messageMatches: currentRemoteMessagePages.flatMap((page) => page.matches.map((match) => ({
        profileId: page.profileId,
        serverId: page.serverId,
        source: "live" as const,
        reachable: true as const,
        match
      }))),
      profiles: selectedRemoteProfiles,
      liveSources: props.machineControl?.liveProjectSources,
      patches: remoteSearchPatches,
      deletedKeys: remoteDeletedKeys
    }
  ), [currentRemoteMessagePages, messageSearchBackendId, messageSearchLastActivity, messageSearchProjects, messageSearchStatus, normalizedQuery, props.machineControl?.liveProjectSources, props.machineControl?.presenceByProfile, props.messageSearchSort, remoteDeletedKeys, remoteMachineCaches, remoteProjectMembers, remoteSearchPatches, remoteTaskSource, requestQuery, selectedRemoteProfiles]);
  const remotePoolCapped = currentRemoteMessagePages.some((page) => page.poolCapped === true);
  const hasOfflineRemoteCacheScope = useMemo(() => {
    if (searchLock !== undefined) return false;
    const presenceByProfile = props.machineControl?.presenceByProfile ?? {};
    const candidateProfileIds = new Set([
      ...selectedRemoteProfiles.map((profile) => profile.id),
      ...remoteMachineCaches.map((cache) => cache.profileId)
    ]);
    for (const profileId of candidateProfileIds) {
      const presence = presenceByProfile[profileId] ?? "offline";
      if (presence === "online" || presence === "current" || presence === "accessDenied" || presence === "identityMismatch") {
        continue;
      }
      if (messageSearchProjects === "all") return true;
      if ((remoteProjectMembers?.get(profileId)?.size ?? 0) > 0) return true;
    }
    return false;
  }, [searchLock, messageSearchProjects, props.machineControl?.presenceByProfile, remoteMachineCaches, remoteProjectMembers, selectedRemoteProfiles]);
  const showPartialSearchDisclosure = !messageSearchLoading
    && !remoteMessageSearchLoading
    && messageSearchError === undefined
    && remoteMessageSearchError === undefined
    && (localPoolCapped || remotePoolCapped || (hasOfflineRemoteCacheScope && (
      parsedRequestQuery.explicit && parsedRequestQuery.terms.length > 0 || typeof remoteTaskSource === "string")));
  const federatedSearchGroups = useMemo(() => projectFederatedSidebarSearchGroups(
    currentSearchProfileId,
    messageSearchLoading || messageSearchError !== undefined ? [] : localSearchCandidates,
    remoteSearchCandidates,
    props.messageSearchSort,
    CONVERSATION_SEARCH_RESULT_LIMIT
  ), [currentSearchProfileId, localSearchCandidates, messageSearchError, messageSearchLoading, props.messageSearchSort, remoteSearchCandidates]);
  const partnerMatches = useSidebarPartnerSearch(props.partnerController,
    props.open && !remotePinsOnly && searchLock === undefined ? normalizedQuery : "", machineSelection ?? "all");
  const searchGroups = useMemo(() => {
    let offset = partnerMatches.length;
    return federatedSearchGroups.map((group) => {
      const optionOffset = offset;
      if (group.kind === "remote") {
        const options = flattenRemoteMachineSearchOptions([group.result], expandedSearchSessions);
        offset += options.length;
        return { ...group, options, optionOffset };
      }
      const expandedIds = expandedSearchSessions.has(group.key) ? new Set([group.result.session.id]) : EMPTY_SESSION_ID_SET;
      const options = flattenConversationSearchOptions([group.result], expandedIds);
      offset += options.length;
      return { ...group, options, optionOffset };
    });
  }, [expandedSearchSessions, federatedSearchGroups, partnerMatches.length]);
  const allSearchOptions: SidebarSearchOption[] = [...partnerMatches, ...searchGroups.flatMap<SidebarSearchOption>(group => group.options)];
  const activeSearchOption = activeSearchOptionKey === undefined
    ? (allSearchOptions.length > 0 ? 0 : -1)
    : allSearchOptions.findIndex((option) => sidebarSearchOptionKey(option, currentSearchProfileId) === activeSearchOptionKey);
  const setActiveSearchOption = (index: number): void => {
    const option = allSearchOptions[index];
    setActiveSearchOptionKey(option === undefined ? undefined : sidebarSearchOptionKey(option, currentSearchProfileId));
  };
  const dialogueWorkspaceIds = useMemo(() => new Set(snapshot.workspaces
    .filter(workspace => workspace.kind === "managedDialogue").map(workspace => workspace.id)), [snapshot.workspaces]);
  const pinnedProjectTargets = useMemo(() => snapshot.targets.filter((target) =>
    target.pinned && !target.archived && (!dialogueWorkspaceIds.has(target.workspaceId)
      || navigationSessions.some(session => session.projectId === target.id))
  ), [dialogueWorkspaceIds, navigationSessions, snapshot.targets]);
  const canHideEmptyProjects = inboxMode || listLayout.groupBy === "project" || pinnedProjectTargets.length > 0;
  const hideEmptyProjects = canHideEmptyProjects && listLayout.hideEmptyProjects === true;
  const pinnedProjectIds = useMemo(() => new Set(pinnedProjectTargets.map((target) => target.id)), [pinnedProjectTargets]);
  const pinnedSessions = useMemo(() => sortSidebarSessions(
    navigationSessions.filter(sidebarTaskPinned),
    "recency"
  ), [navigationSessions]);
  const allPinnedSessionEntries = useMemo<readonly SidebarPinnedSessionEntry[]>(() => [
    ...pinnedSessions.map((session) => ({ kind: "session" as const, id: session.id, session })),
    ...allRemoteMachineCaches.flatMap((cache) => cache.sessions
      .filter(sidebarTaskPinned)
      .map((session) => ({
        kind: "remoteSession" as const,
        id: `${SIDEBAR_PINNED_REMOTE_SESSION_PREFIX}${cache.profileId}:${session.id}`,
        cache,
        session
      })))
  ].sort((left, right) => {
    const leftActivity = left.kind === "session" ? left.session.updatedAt : left.session.lastActivityAt;
    const rightActivity = right.kind === "session" ? right.session.updatedAt : right.session.lastActivityAt;
    return rightActivity - leftActivity || left.id.localeCompare(right.id);
  }), [allRemoteMachineCaches, pinnedSessions]);
  const allPinnedIds = useMemo(() => [
    ...allPinnedSessionEntries.map((entry) => entry.id),
    ...pinnedProjectTargets.map((target) => `${SIDEBAR_PINNED_PROJECT_PREFIX}${target.id}`)
  ], [allPinnedSessionEntries, pinnedProjectTargets]);
  const pinnedOrder = useMemo(() => normalizeManualSidebarOrder(
    sidebarLayout.manualPinnedOrder,
    allPinnedIds
  ), [allPinnedIds, sidebarLayout.manualPinnedOrder]);
  const pinnedRank = useMemo(() => new Map(pinnedOrder.map((id, index) => [id, index])), [pinnedOrder]);
  const pinnedEntries = useMemo<readonly SidebarPinnedEntry[]>(() => {
    const visibleRemoteProfileIds = new Set(remoteMachineCaches.map((cache) => cache.profileId));
    const entries = allPinnedSessionEntries.filter((entry) => entry.kind === "session"
      ? currentMachineIncluded : visibleRemoteProfileIds.has(entry.cache.profileId));
    const projects = currentMachineIncluded ? pinnedProjectTargets.map((target) => ({
      kind: "project" as const,
      id: `${SIDEBAR_PINNED_PROJECT_PREFIX}${target.id}`,
      target,
      sessions: sortSidebarSessions(navigationSessions.filter((session) => session.projectId === target.id && !session.pinned && !session.archived), sidebarLayout.sortBy, priorityContext)
    })).filter(project => !hideEmptyProjects || project.sessions.length > 0) : [];
    return [...entries, ...projects].sort((left, right) =>
      (pinnedRank.get(left.id) ?? Number.MAX_SAFE_INTEGER) - (pinnedRank.get(right.id) ?? Number.MAX_SAFE_INTEGER));
  }, [allPinnedSessionEntries, currentMachineIncluded, hideEmptyProjects, navigationSessions, pinnedProjectTargets, pinnedRank, priorityContext, remoteMachineCaches, sidebarLayout.sortBy]);
  const partnerList = ownerLayout.partnerList ?? DEFAULT_SIDEBAR_PARTNER_LIST;
  const partnerNavigation = useSidebarPartners(props.partnerController, partnerList, props.open && props.mode === "expanded"
    && !inboxMode && !normalizedQuery && !showArchived, navigationSessions, machineSelection,
    sourceFiltered ? (profile, source) => {
      const pluginScope = JSON.stringify(profile.id === localProfile?.id ? localSearchProfileKey : remoteMachineProfileKey(profile));
      const scope = savedConnectionProfileKey(profile), waiting = liveAwaitingSessionIds(source);
      return session => matchesListSource(session, sourceFilters, pluginScope, scope, waiting);
    } : undefined, (profile, row) => matchesPartnerChannelFilters(row, sourceFilters, savedConnectionProfileKey(profile),
      JSON.stringify(profile.id === localProfile?.id ? localSearchProfileKey : remoteMachineProfileKey(profile))));
  const nestedPartnerIds = new Set(partnerNavigation.selected?.local ? partnerNavigation.displayed.map(({ session }) => session.id) : []);
  const remotePartnerProfile = partnerNavigation.selected?.local === false ? partnerNavigation.selected.profile : undefined;
  const remotePartnerGeneration = partnerNavigation.remoteGeneration?.toString();
  const remotePartnerById = new Map(partnerNavigation.displayed.map(({ row }) => [row.sessionId, row]));
  const expandedRemoteMachineTasks = remotePartnerProfile === undefined || remotePartnerGeneration === undefined ? remoteMachineTaskEntries
    : remoteMachineTaskEntries.filter(({ cache, session }) => {
      const observed = remotePartnerById.get(session.id);
      return !observed || cache.profileId !== remotePartnerProfile.id || cache.serverId !== remotePartnerProfile.serverId
        || cache.deviceId !== remotePartnerProfile.deviceId || cache.origin !== remotePartnerProfile.origin
        || cache.cursor?.generation !== remotePartnerGeneration
        || session.inbox?.targetId !== observed.targetId || session.inbox.generation !== observed.generation.toString();
    });
  const recent = sortSidebarSessions(filterSidebarSessions(
    listSessions.filter((session) => !nestedPartnerIds.has(session.id) && !sidebarTaskPinned(session)
      && (session.archived || session.projectId === undefined || !pinnedProjectIds.has(session.projectId))),
    sidebarLayout,
    Date.now(),
    hiddenProjectIds
  ), sidebarLayout.sortBy, priorityContext);
  const railPinnedEntries = pinnedEntries.filter((entry): entry is SidebarPinnedSessionEntry => entry.kind !== "project");
  const activeContentFilterCount = sidebarContentFilterCount(listLayout) + Number(hideEmptyProjects);
  const allTargetsInBaselineOrder = sortSidebarTargets(
    snapshot.targets,
    navigationSessions,
    sidebarLayout.sortBy,
    "activity",
    [],
    priorityContext
  );
  const allTargetIds = allTargetsInBaselineOrder.map((target) => target.id);
  const sidebarOrderSource = JSON.stringify([allPinnedIds, allTargetIds]);
  const orderedTargets = sortSidebarTargets(
    snapshot.targets,
    recent,
    sidebarLayout.sortBy,
    sidebarLayout.projectOrder,
    normalizeManualSidebarOrder(sidebarLayout.manualProjectOrder, allTargetIds),
    priorityContext
  );
  // An empty project has no session to prove a source or activity match.
  // Keep the full owner order above, including slots hidden by these filters.
  const showEmptyTarget = (target: TargetView): boolean => currentMachineIncluded && !hideEmptyProjects && !dialogueWorkspaceIds.has(target.workspaceId)
    && !showArchived && !sourceFiltered && sidebarLayout.lastActivity === "all"
    && (!sidebarBackends.size || sidebarBackends.has(target.backendId))
    && (sidebarLayout.projectFilter === "all" || sidebarLayout.projectFilter.includes(target.id));
  const recentProjectIds = new Set(recent.map(session => session.projectId));
  const mainTargets = orderedTargets.filter(target => target.archived || recentProjectIds.has(target.id)
    || (!target.pinned && showEmptyTarget(target)));
  const hasLocalRows = recent.length > 0 || (sidebarLayout.groupBy === "project" && mainTargets.some(target => !target.archived));
  const railLocalPanelSessions = sortSidebarSessions(filterSidebarSessions(
    listSessions.filter((session) => !sidebarTaskPinned(session)),
    sidebarLayout,
    Date.now(),
    hiddenProjectIds
  ), sidebarLayout.sortBy, priorityContext);
  const railLocalProjectEntries = orderedTargets.flatMap<SidebarRailProjectEntry>((target) => {
    if (target.archived) return [];
    const targetSessions = railLocalPanelSessions.filter((session) => session.projectId === target.id);
    if (targetSessions.length === 0 && !(pinnedProjectIds.has(target.id) ? currentMachineIncluded && !hideEmptyProjects : showEmptyTarget(target))) return [];
    return [{ kind: "local", id: target.id, name: target.name, target, sessions: targetSessions }];
  });
  const railRemoteProjectEntries = useMemo<readonly SidebarRailProjectEntry[]>(() => {
    const grouped = new Map<string, { readonly cache: MachineCacheView; readonly name: string; readonly sessions: MachineSessionCacheView[] }>();
    for (const { cache, session } of remoteMachineTaskEntries) {
      const project = sidebarRemoteNavigationProject(session);
      if (project === undefined) continue;
      const id = `${cache.profileId}\u0000${project.key}`;
      const current = grouped.get(id);
      if (current === undefined) grouped.set(id, { cache, name: `${project.name} · ${cache.name}`, sessions: [session] });
      else current.sessions.push(session);
    }
    return [...grouped.entries()].map(([id, group]) => ({
      kind: "remote" as const,
      id: `remote-project:${id}`,
      name: group.name,
      cache: group.cache,
      sessions: group.sessions.sort((left, right) => right.lastActivityAt - left.lastActivityAt || left.id.localeCompare(right.id))
    })).sort((left, right) => {
      const leftActivity = left.kind === "remote" ? left.sessions[0]?.lastActivityAt ?? 0 : 0;
      const rightActivity = right.kind === "remote" ? right.sessions[0]?.lastActivityAt ?? 0 : 0;
      return rightActivity - leftActivity || left.name.localeCompare(right.name);
    });
  }, [remoteMachineTaskEntries]);
  const railProjectEntries = [...railLocalProjectEntries, ...railRemoteProjectEntries];
  const railProjectsView = sidebarSessionListView({
    items: railProjectEntries,
    showAll: showAllRailProjects,
    minimumVisible: SIDEBAR_PROJECT_LIST_MINIMUM_VISIBLE,
    isCurrent: (entry) => entry.kind === "local" && entry.sessions.some((session) => session.id === activeSessionId),
    hasAttention: (entry) => entry.kind === "local"
      ? entry.target.pinned || sidebarGroupIndicatorState(entry.sessions, priorityContext) !== undefined
      : entry.sessions.some((session) => remoteCachedStatus(session) !== undefined)
  });
  const railDialogueSessions = railLocalPanelSessions.filter((session) => sidebarNavigationProjectId(session, hiddenProjectIds) === undefined);
  const railRemoteDialogueEntries = remoteMachineTaskEntries
    .filter(({ session }) => sidebarRemoteNavigationProject(session) === undefined)
    .sort((left, right) => right.session.lastActivityAt - left.session.lastActivityAt
      || left.cache.profileId.localeCompare(right.cache.profileId)
      || left.session.id.localeCompare(right.session.id));
  const visibleProjectGroupIds = mainTargets
    .filter((target) => !target.archived && recentProjectIds.has(target.id))
    .map((target) => target.id);
  const [paletteReveal, setPaletteReveal] = useState<{ targetId: string; stillVisible(): boolean }>();
  const isPinnedProjectVisible = (targetId: string) => pinnedEntries.some(entry => entry.kind === "project" && entry.target.id === targetId);
  const canReveal = (targetId: string) => !inboxMode && !normalizedQuery && !showArchived
    && (isPinnedProjectVisible(targetId) || (sidebarLayout.groupBy === "project" && visibleProjectGroupIds.includes(targetId)));
  useEffect(() => {
    if (!paletteReveal) return;
    const clear = () => setPaletteReveal(current => current === paletteReveal ? undefined : current);
    if (!paletteReveal.stillVisible() || !canReveal(paletteReveal.targetId)) { clear(); return; }
    if (props.mode !== "expanded") {
      const timeout = window.setTimeout(clear, 1_000);
      window.addEventListener("pointerdown", clear, true);
      window.addEventListener("keydown", clear, true);
      return () => {
        window.clearTimeout(timeout);
        window.removeEventListener("pointerdown", clear, true);
        window.removeEventListener("keydown", clear, true);
      };
    }
    clear();
    const list = sessionListRef.current;
    if (!list || list.ownerDocument.body.classList.contains("modal-open") || list.ownerDocument.visibilityState === "hidden") return;
    const header = [...list.querySelectorAll<HTMLElement>("[data-project-header]")]
      .find(element => element.dataset.projectHeader === paletteReveal.targetId && !element.closest("[hidden],[inert],[aria-hidden='true']"));
    header?.scrollIntoView?.({ block: "nearest" });
    header?.focus({ preventScroll: true });
  }, [paletteReveal, props.mode, snapshot, sidebarLayout]);
  const visibleDialogueGrouped = sidebarLayout.groupBy === "project"
    && sidebarLayout.groupDialogue
    && recent.some((session) => sidebarNavigationProjectId(session, hiddenProjectIds) === undefined);
  const visibleScheduleGroupKeys = groupSidebarScheduleSessions(recent, snapshot.schedules)
    .flatMap((entry) => entry.kind === "scheduleGroup" ? [entry.group.key] : []);
  const expandedScheduleGroupKeys = readExpandedScheduleGroups(props.sidebarOwnerId);
  const hasVisibleProjectOrDialogueGroups = sidebarLayout.groupBy === "project"
    && (visibleProjectGroupIds.length > 0 || visibleDialogueGrouped);
  const hasVisibleAutomationGroups = visibleScheduleGroupKeys.length > 0;
  const hasVisibleLocalGroupLayer = hasVisibleProjectOrDialogueGroups || hasVisibleAutomationGroups;
  const allVisibleGroupsCollapsed = hasVisibleLocalGroupLayer
    && (!hasVisibleProjectOrDialogueGroups || (visibleProjectGroupIds.every((targetId) => collapsedTargets.has(targetId))
      && (!visibleDialogueGrouped || sidebarLayout.collapsedDialogue)))
    && visibleScheduleGroupKeys.every((key) => !expandedScheduleGroupKeys.has(key));
  const visibleRemoteDeviceIds = [...new Set(remoteMachineTaskEntries.map(({ cache }) => cache.profileId))];
  const localDeviceId = props.machineControl?.activeProfile.id;
  const deviceLayerActive = sidebarLayout.groupDevice
    && remoteMachineCaches.length > 0
    && (hasLocalRows || visibleRemoteDeviceIds.length > 0);
  const visibleDeviceIds = deviceLayerActive
    ? [...(hasLocalRows && localDeviceId !== undefined ? [localDeviceId] : []), ...visibleRemoteDeviceIds]
    : [];
  const activePin = activeSession && pinnedEntries.find(entry => entry.kind === "session"
    ? entry.session.id === activeSession.id
    : entry.kind === "project" && entry.sessions.some(session => session.id === activeSession.id));
  const activeInMain = activeSession && recent.some(session => session.id === activeSession.id);
  const locatable = props.open && props.mode === "expanded" && !inboxMode && !normalizedQuery && currentMachineIncluded
    && (activePin || activeInMain) ? activeSession : undefined;
  const location = useSidebarTaskLocation(sessionListRef, locatable && JSON.stringify([
    sessionSelectionOwnerKey, snapshot.generation.toString(), locatable.id, locatable.generation.toString(),
    locatable.projectId, activePin?.id, sidebarLayout.groupBy
  ]));
  const locateCurrentTask = locatable && (() => {
    const projectId = activePin?.kind === "project" ? activePin.target.id
      : !activePin && sidebarLayout.groupBy === "project" ? sidebarNavigationProjectId(locatable, hiddenProjectIds) : undefined;
    const revealProject = projectId !== undefined && collapsedTargets.has(projectId);
    const revealDialogue = !activePin && sidebarLayout.groupBy === "project" && !projectId
      && sidebarLayout.groupDialogue && sidebarLayout.collapsedDialogue;
    const revealPins = activePin && sidebarLayout.collapsedPinned;
    if (revealPins || revealProject || revealDialogue) props.onSidebarOwnerLayoutChange({
      ...(revealPins ? { collapsedPinned: false } : {}),
      ...(revealProject ? { collapsedProjectIds: sidebarLayout.collapsedProjectIds.filter(id => id !== projectId) } : {}),
      ...(revealDialogue ? { collapsedDialogue: false } : {})
    });
    if (!activePin && deviceLayerActive && localDeviceId && collapsedDeviceSections.has(localDeviceId)) toggleDeviceSection(localDeviceId);
    location.locate(locatable.id);
  });
  const allVisibleDevicesCollapsed = deviceLayerActive
    && visibleDeviceIds.every((profileId) => collapsedDeviceSections.has(profileId));
  const foldAction: "collapseGroups" | "collapseDevices" | "expandAll" | undefined = hasVisibleLocalGroupLayer && !allVisibleGroupsCollapsed
    ? "collapseGroups"
    : deviceLayerActive && !allVisibleDevicesCollapsed
      ? "collapseDevices"
      : hasVisibleLocalGroupLayer || deviceLayerActive
        ? "expandAll"
        : undefined;
  const toggleAllVisibleGroups = (): void => {
    if (foldAction === "collapseGroups") {
      if (hasVisibleProjectOrDialogueGroups) {
        props.onSidebarOwnerLayoutChange({
          collapsedProjectIds: [...new Set([...collapsedTargets, ...visibleProjectGroupIds])],
          collapsedDialogue: sidebarLayout.collapsedDialogue || visibleDialogueGrouped
        });
      }
      if (hasVisibleAutomationGroups) {
        setScheduleGroupFoldIntent((current) => ({ revision: (current?.revision ?? 0) + 1, collapsed: true }));
      }
      return;
    }
    if (foldAction === "collapseDevices") {
      setCollapsedDeviceSections(new Set(visibleDeviceIds));
      return;
    }
    if (foldAction === "expandAll") {
      props.onSidebarOwnerLayoutChange({ collapsedProjectIds: [], collapsedDialogue: false });
      setCollapsedDeviceSections(new Set());
      if (hasVisibleAutomationGroups) {
        setScheduleGroupFoldIntent((current) => ({ revision: (current?.revision ?? 0) + 1, collapsed: false }));
      }
    }
  };
  const toggleDeviceSection = (profileId: string): void => setCollapsedDeviceSections((current) => {
    const next = new Set(current);
    if (next.has(profileId)) next.delete(profileId);
    else next.add(profileId);
    return next;
  });
  const reducedMotion = useReducedMotionPreference();
  const previousPinnedOwnerRef = useRef(props.sidebarOwnerId);
  const previousPinnedIdsRef = useRef<ReadonlySet<string>>(new Set(allPinnedIds));
  const activeTarget = activeSession === undefined
    ? undefined
    : snapshot.targets.find((candidate) => candidate.id === activeSession.targetId);
  const searchPopupOpen = normalizedQuery !== "";
  const withGroupNavigation = props.groupNavigation && !searchPopupOpen ? props.groupNavigation : (partners: ReactNode) => partners;
  const ownerSelectedSessionIds = sessionSelectionOwnerRef.current === sessionSelectionOwnerKey
    ? selectedSessionIds
    : EMPTY_SESSION_ID_SET;
  const sessionsById = useMemo(
    () => new Map(snapshot.sessions.map((session) => [session.id, session])),
    [snapshot.sessions]
  );
  const selectedSessions = useMemo(() => [...ownerSelectedSessionIds]
    .map((sessionId) => sessionsById.get(sessionId))
    .filter((session): session is SessionView => session !== undefined), [ownerSelectedSessionIds, sessionsById]);
  const activeSearchDescendant = activeSearchOption >= 0 && allSearchOptions[activeSearchOption] !== undefined
    ? searchOptionId(activeSearchOption)
    : undefined;

  useEffect(() => {
    if (sidebarLayout.projectFilter === "all") return;
    const activeProjectIds = new Set(visibleTargets.map((target) => target.id));
    if (navigationSessions.some((session) => sidebarNavigationProjectId(session, hiddenProjectIds) === undefined)) {
      activeProjectIds.add(SIDEBAR_DIALOGUE_FILTER_ID);
    }
    const next = sidebarLayout.projectFilter.filter((projectId) => activeProjectIds.has(projectId));
    if (next.length === sidebarLayout.projectFilter.length) return;
    props.onSidebarOwnerLayoutChange({ projectFilter: next.length === 0 ? "all" : next });
  }, [hiddenProjectIds, sidebarLayout.projectFilter, navigationSessions, visibleTargets]);

  useEffect(() => {
    const delayMs = attentionVisibility.nextRevealDelayMs;
    if (delayMs === undefined) return;
    const timer = setTimeout(() => setAttentionClockRevision((current) => current + 1), delayMs);
    return () => clearTimeout(timer);
  }, [attentionClockRevision, attentionVisibility.nextRevealDelayMs, snapshot.sessions]);

  useEffect(() => {
    const generation = ++messageSearchGenerationRef.current;
    setMessageSearchError(undefined);
    if (normalizedQuery === "" || !currentMachineIncluded || !searchCurrentProject || localTaskSource === false
      || (parsedRequestQuery.explicit && parsedRequestQuery.terms.length === 0)) {
      setMessageMatches([]);
      setLocalPoolCapped(false);
      setMessageSearchLoading(false);
      return;
    }
    setMessageMatches([]);
    setLocalPoolCapped(false);
    setMessageSearchLoading(true);
    const abort = new AbortController();
    const skipHybrid = parsedRequestQuery.explicit;
    const searchFilters: SessionMessageSearchFiltersView = {
      ...(localTaskSource === undefined ? {} : { taskSource: localTaskSource }),
      ...(messageSearchSessionScopeKey === undefined ? {} : { sessionIds: JSON.parse(messageSearchSessionScopeKey) as string[] }),
      ...(messageSearchBackendId === "all" ? {} : { backendIds: [messageSearchBackendId] }),
      ...(messageSearchStatus === "all" ? {} : { sessionStatus: messageSearchStatus }),
      ...(messageSearchLastActivity === "all"
        ? {}
        : {
            sessionActivityFrom: Date.now()
              - MESSAGE_SEARCH_ACTIVITY_DAYS[messageSearchLastActivity] * MESSAGE_SEARCH_DAY_MS
          })
    };
    let hybridSucceeded = false;
    const failedStages = new Set<"keyword" | "hybrid">();
    const searchStage = (mode: "keyword" | "hybrid"): void => {
      void searchMessagesRef.current(requestQuery, mode, searchFilters, abort.signal).then((response) => {
        if (messageSearchGenerationRef.current !== generation) return;
        if (mode === "keyword" && hybridSucceeded) return;
        if (mode === "hybrid") hybridSucceeded = true;
        const matches = "matches" in response ? response.matches : response;
        const poolCapped = "matches" in response && response.poolCapped === true;
        setMessageMatches(matches);
        setLocalPoolCapped(poolCapped);
        setMessageSearchLoading(false);
        setMessageSearchError(undefined);
      }).catch((error: unknown) => {
        if (messageSearchGenerationRef.current !== generation || messageSearchWasAborted(abort.signal, error)) return;
        failedStages.add(mode);
        if (failedStages.size < (skipHybrid ? 1 : 2)) return;
        setMessageSearchLoading(false);
        setMessageSearchError(t("nav.messageSearchFailed"));
      });
    };
    const keywordTimer = setTimeout(() => searchStage("keyword"), CONVERSATION_KEYWORD_DEBOUNCE_MS);
    const hybridTimer = skipHybrid ? undefined : setTimeout(() => searchStage("hybrid"), CONVERSATION_HYBRID_DEBOUNCE_MS);
    return () => {
      clearTimeout(keywordTimer);
      if (hybridTimer !== undefined) clearTimeout(hybridTimer);
      abort.abort(new DOMException("Superseded search", "AbortError"));
      if (messageSearchGenerationRef.current === generation) messageSearchGenerationRef.current += 1;
    };
  }, [currentMachineIncluded, localTaskSource, messageSearchBackendId, messageSearchLastActivity, messageSearchStatus, messageSearchSessionScopeKey, normalizedQuery, parsedRequestQuery.explicit, parsedRequestQuery.terms.length, requestQuery, searchCurrentProject, t]);

  useEffect(() => {
    const generation = ++remoteMessageSearchGenerationRef.current;
    setRemoteMessageSearchError(undefined);
    const searchRemoteMessages = searchRemoteMessagesRef.current;
    if (normalizedQuery === "" || searchRemoteMessages === undefined || remoteProjectScopeKey === "[]" || remoteTaskSource === false
      || (parsedRequestQuery.explicit && parsedRequestQuery.terms.length === 0)) {
      setRemoteMessagePages([]);
      setRemoteMessageSearchLoading(false);
      return;
    }
    setRemoteMessagePages([]);
    setRemoteMessageSearchLoading(true);
    const abort = new AbortController();
    const skipHybrid = parsedRequestQuery.explicit;
    const selectedProjects = remotePinsOnly ? "pinned" : remoteProjectScopeKey === undefined ? undefined : (JSON.parse(remoteProjectScopeKey) as
      Array<{ project: RemoteSessionMessageSearchProject }>).map(choice => choice.project);
    const searchFilters: SessionMessageSearchFiltersView = {
      ...(remoteTaskSource === undefined ? {} : { taskSource: remoteTaskSource }),
      ...(messageSearchBackendId === "all" ? {} : { backendIds: [messageSearchBackendId] }),
      ...(messageSearchStatus === "all" ? {} : { sessionStatus: messageSearchStatus }),
      ...(messageSearchLastActivity === "all"
        ? {}
        : {
            sessionActivityFrom: Date.now()
              - MESSAGE_SEARCH_ACTIVITY_DAYS[messageSearchLastActivity] * MESSAGE_SEARCH_DAY_MS
          })
    };
    type StageResult = readonly FederatedSessionMessageSearchOutcome[] | "failed";
    let keywordResult: StageResult | undefined;
    let hybridResult: StageResult | undefined;
    const search = async (mode: "keyword" | "hybrid"): Promise<void> => {
      let result: StageResult;
      try {
        result = await searchRemoteMessages(requestQuery, mode, searchFilters, abort.signal, selectedProjects);
      } catch (error) {
        if (messageSearchWasAborted(abort.signal, error)) return;
        result = "failed";
      }
      if (abort.signal.aborted || remoteMessageSearchGenerationRef.current !== generation) return;
      if (mode === "keyword") keywordResult = result;
      else hybridResult = result;

      const keywordOutcomes = keywordResult === "failed" ? [] : keywordResult?.filter((outcome) => outcome.isCurrent()) ?? [];
      const hybridOutcomes = hybridResult === "failed" ? undefined : hybridResult?.filter((outcome) => outcome.isCurrent());
      const keywordPages = new Map(keywordOutcomes.filter((outcome) => outcome.status === "succeeded")
        .map((page) => [page.profileId, page] as const));
      // A successful hybrid page, even empty, replaces the keyword page for its stream.
      const pages = hybridOutcomes?.flatMap((outcome) => {
        if (outcome.status === "succeeded") return [outcome];
        const fallback = keywordPages.get(outcome.profileId);
        return fallback?.epoch === outcome.epoch && fallback.serverId === outcome.serverId ? [fallback] : [];
      }) ?? [...keywordPages.values()];
      const failed = keywordResult === "failed" || hybridResult === "failed"
        || keywordOutcomes.some((outcome) => outcome.status === "failed")
        || hybridOutcomes?.some((outcome) => outcome.status === "failed") === true;
      const waitingForFallback = skipHybrid
        ? keywordResult === undefined
        : (keywordResult === undefined || hybridResult === undefined);
      setRemoteMessagePages(pages);
      setRemoteMessageSearchLoading(pages.length === 0 && failed && waitingForFallback);
      setRemoteMessageSearchError(pages.length === 0 && failed && !waitingForFallback ? t("nav.remoteMessageSearchFailed") : undefined);
    };
    const keywordTimer = setTimeout(() => { void search("keyword"); }, CONVERSATION_KEYWORD_DEBOUNCE_MS);
    const hybridTimer = skipHybrid ? undefined : setTimeout(() => { void search("hybrid"); }, CONVERSATION_HYBRID_DEBOUNCE_MS);
    return () => {
      clearTimeout(keywordTimer);
      if (hybridTimer !== undefined) clearTimeout(hybridTimer);
      abort.abort(new DOMException("Superseded search", "AbortError"));
      if (remoteMessageSearchGenerationRef.current === generation) remoteMessageSearchGenerationRef.current += 1;
    };
  }, [messageSearchBackendId, messageSearchLastActivity, messageSearchStatus, normalizedQuery, parsedRequestQuery.explicit, parsedRequestQuery.terms.length, remoteMessageSearchScopeKey, remotePinsOnly, remoteProjectScopeKey, remoteTaskSource, requestQuery, t]);

  useEffect(() => {
    setExpandedSearchSessions(new Set());
  }, [messageSearchBackendId, messageSearchLastActivity, messageSearchProjects, messageSearchSource, messageSearchStatus, normalizedQuery, props.messageSearchSort, requestQuery]);

  useEffect(() => {
    setRemoteSearchPatches(new Map());
    setRemoteDeletedKeys(new Set());
  }, [props.sidebarOwnerId, requestQuery]);

  useEffect(() => {
    if (activeSearchOption < 0) return;
    document.getElementById(searchOptionId(activeSearchOption))?.scrollIntoView?.({ block: "nearest" });
  }, [activeSearchOption]);

  useEffect(() => {
    const closeSidebarMenus = (event: MouseEvent): void => {
      const target = event.target as Node | null;
      for (const menu of [searchFilterRef.current, railSearchFilterRef.current]) {
        if (menu?.open === true && (target === null || !menu.contains(target))) menu.open = false;
      }
    };
    document.addEventListener("mousedown", closeSidebarMenus, true);
    return () => document.removeEventListener("mousedown", closeSidebarMenus, true);
  }, []);

  useEffect(() => {
    if (props.open && props.mode === "rail") return;
    if (railDragFrameRef.current !== undefined) {
      cancelAnimationFrame(railDragFrameRef.current);
      railDragFrameRef.current = undefined;
    }
    setRailSearchDragging(false);
    setRailSearchOpen(false);
  }, [props.mode, props.open]);

  useEffect(() => () => {
    if (railDragFrameRef.current !== undefined) cancelAnimationFrame(railDragFrameRef.current);
  }, []);

  useEffect(() => {
    const ownerWindow = railSearchButtonRef.current?.ownerDocument.defaultView ?? window;
    const focusSearch = (): void => {
      if (props.mode === "rail") {
        setRailPanel(undefined);
        setRailSearchOpen(true);
        ownerWindow.requestAnimationFrame(() => railSearchInputRef.current?.focus({ preventScroll: true }));
      } else {
        if (!props.open) props.onExpand();
        ownerWindow.requestAnimationFrame(() => props.searchInputRef.current?.focus({ preventScroll: true }));
      }
    };
    const onSearchEvent = (): void => focusSearch();
    const onShortcut = (event: globalThis.KeyboardEvent): void => {
      if (!props.open || props.mode !== "rail") return;
      if (event.isComposing || event.defaultPrevented || event.repeat) return;
      const explicitMatch = eventMatchesAppShortcut("search-tasks", event, props.appShortcutOverrides, currentAppShortcutPlatform());
      const defaultRailMatch = props.appShortcutOverrides?.["search-tasks"] === undefined
        && (event.code === "KeyK" || event.key.toLowerCase() === "k") && isSidebarPrimaryModifier(event);
      if (!explicitMatch && !defaultRailMatch) return;
      const ownerDocument = ownerWindow.document;
      if (ownerDocument.body.classList.contains("modal-open")
        || ownerDocument.body.dataset.appShortcutRecording === "1"
        || ownerDocument.querySelector("[role='dialog']:not([data-conversation-search-popover]), [role='alertdialog']") !== null) {
        return;
      }
      event.preventDefault();
      focusSearch();
    };
    ownerWindow.addEventListener("joko:search-tasks", onSearchEvent);
    ownerWindow.addEventListener("keydown", onShortcut);
    return () => {
      ownerWindow.removeEventListener("joko:search-tasks", onSearchEvent);
      ownerWindow.removeEventListener("keydown", onShortcut);
    };
  }, [props.appShortcutOverrides, props.mode, props.onExpand, props.open, props.searchInputRef]);

  const applyReconciledSidebarOrder = useEffectEvent(props.onSidebarOwnerLayoutChange);
  useEffect(() => {
    const [pinnedIds, targetIds] = JSON.parse(sidebarOrderSource) as [string[], string[]];
    const ownerChanged = previousPinnedOwnerRef.current !== props.sidebarOwnerId;
    const previousPinnedIds = previousPinnedIdsRef.current;
    const newlyPinnedIds = ownerChanged ? [] : pinnedIds.filter((id) => !previousPinnedIds.has(id));
    previousPinnedOwnerRef.current = props.sidebarOwnerId;
    previousPinnedIdsRef.current = new Set(pinnedIds);
    const nextPinnedOrder = newlyPinnedIds.length > 0
      ? promoteNewPinnedSidebarIds(sidebarLayout.manualPinnedOrder, pinnedIds, newlyPinnedIds)
      : normalizeManualSidebarOrder(sidebarLayout.manualPinnedOrder, pinnedIds);
    const nextProjectOrder = normalizeManualSidebarOrder(sidebarLayout.manualProjectOrder, targetIds);
    const activeTargets = new Set(targetIds);
    const nextCollapsed = sidebarLayout.collapsedProjectIds.filter((id) => activeTargets.has(id));
    const patch: {
      manualPinnedOrder?: readonly string[];
      manualProjectOrder?: readonly string[];
      collapsedProjectIds?: readonly string[];
    } = {};
    if ((newlyPinnedIds.length > 0 || sidebarLayout.manualPinnedOrder.length > 0)
      && !sameSidebarOrder(nextPinnedOrder, sidebarLayout.manualPinnedOrder)) {
      patch.manualPinnedOrder = nextPinnedOrder;
    }
    if ((sidebarLayout.projectOrder === "custom" || sidebarLayout.manualProjectOrder.length > 0)
      && !sameSidebarOrder(nextProjectOrder, sidebarLayout.manualProjectOrder)) {
      patch.manualProjectOrder = nextProjectOrder;
    }
    if (!sameSidebarOrder(nextCollapsed, sidebarLayout.collapsedProjectIds)) {
      patch.collapsedProjectIds = nextCollapsed;
    }
    if (Object.keys(patch).length > 0) applyReconciledSidebarOrder(patch);
  }, [props.sidebarOwnerId, sidebarLayout, sidebarOrderSource]);

  useEffect(() => {
    if (messageSearchBackendId !== "all" && !snapshot.backends.some((backend) => backend.id === messageSearchBackendId)) {
      setMessageSearchBackendId("all");
    }
    if (typeof messageSearchProjects !== "string") {
      const available = new Set(visibleTargets.map((target) => target.id));
      const next = messageSearchProjects.filter(project => project.profileKey !== localSearchProfileKey || available.has(project.projectId));
      if (next.length !== messageSearchProjects.length) setMessageSearchProjects(next.length === 0 ? "all" : next);
    }
  }, [localSearchProfileKey, messageSearchBackendId, messageSearchProjects, snapshot.backends, visibleTargets]);

  const pruneSelectionToVisibleRows = useCallback((): void => {
    const visible = new Set(visibleSidebarSessionIds(sessionListRef.current));
    setSelectedSessionIds((current) => {
      const next = new Set([...current].filter((sessionId) => visible.has(sessionId)));
      return sameStringSet(current, next) ? current : next;
    });
    if (selectionAnchorRef.current !== undefined && !visible.has(selectionAnchorRef.current)) {
      selectionAnchorRef.current = undefined;
    }
  }, []);

  useLayoutEffect(() => {
    if (sessionSelectionOwnerRef.current !== sessionSelectionOwnerKey) {
      sessionSelectionOwnerRef.current = sessionSelectionOwnerKey;
      selectionAnchorRef.current = undefined;
      setSelectedSessionIds((current) => current.size === 0 ? current : new Set());
      return;
    }
    if (selectedSessionIds.size > 0) pruneSelectionToVisibleRows();
  });

  useEffect(() => {
    if (ownerSelectedSessionIds.size === 0) return;
    const root = sessionListRef.current;
    const OwnerMutationObserver = root?.ownerDocument.defaultView?.MutationObserver;
    if (root === null || root === undefined || OwnerMutationObserver === undefined) return;
    const observer = new OwnerMutationObserver(pruneSelectionToVisibleRows);
    observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["hidden", "aria-hidden", "inert", "data-sidebar-row-order"]
    });
    return () => observer.disconnect();
  }, [ownerSelectedSessionIds.size, pruneSelectionToVisibleRows, sessionSelectionOwnerKey]);

  const takeVisibleBulkSelection = (): readonly SessionView[] => {
    if (sessionSelectionOwnerRef.current !== sessionSelectionOwnerKey) return [];
    const visible = new Set(visibleSidebarSessionIds(sessionListRef.current));
    return [...selectedSessionIds]
      .filter((sessionId) => visible.has(sessionId))
      .map((sessionId) => sessionsById.get(sessionId))
      .filter((session): session is SessionView => session !== undefined);
  };

  const clearSessionSelection = (): void => {
    setSelectedSessionIds(new Set());
    selectionAnchorRef.current = undefined;
  };
  const settleSessionSelection = (completed: ReadonlySet<string>): void => {
    if (sessionSelectionOwnerRef.current !== sessionSelectionOwnerKey || !completed.size) return;
    setSelectedSessionIds(current => new Set([...current].filter(id => !completed.has(id))));
    if (selectionAnchorRef.current && completed.has(selectionAnchorRef.current)) selectionAnchorRef.current = undefined;
  };
  const archiveSelectedSessions = (): void => {
    const sessions = takeVisibleBulkSelection();
    if (!sessions.length || props.selectionPending) return;
    props.onTaskBatch?.({
      ...selectTaskBatch(t("session.archiveSelection"), { case: "selection", value: true }, sessions, true),
      onSettled: settleSessionSelection
    });
  };

  const activateSearchOption = (option: SidebarSearchOption | undefined): void => {
    if (option === undefined) return;
    if (option.kind === "partnerConversation") {
      const current = props.partnerController;
      if (!current || document.visibilityState === "hidden" || !partnerMatches.some(match => match.key === option.key)) return;
      setRailSearchOpen(false);
      if (option.row) {
        const destination = option.row.initializationState === "ready" ? "session" : "preparation";
        void current.openSourcePartner?.(option.source, option.id, destination)
          .then(() => props.onClose()).catch(() => notifySidebar(t("partners.loadFailed")));
      } else {
        current.navigate({ kind: "partners", groupId: option.id });
        props.onClose();
      }
      return;
    }
    if (option.kind === "remoteMessage") {
      setRailSearchOpen(false);
      props.machineControl?.onOpenMessageMatch(option.profileId, option.match);
      props.onClose();
      return;
    }
    if (option.kind === "remoteExpand") {
      setExpandedSearchSessions((current) => new Set(current).add(federatedSessionSearchKey(option.profileId, option.session.id)));
      return;
    }
    if (option.kind === "remoteSession") {
      setRailSearchOpen(false);
      props.machineControl?.onOpenCachedSession(option.profileId, option.session.id, true);
      props.onClose();
      return;
    }
    const activation = resolveConversationSearchActivation(option);
    if (activation.kind === "expand") {
      setExpandedSearchSessions((current) => new Set(current).add(federatedSessionSearchKey(currentSearchProfileId, activation.sessionId)));
      return;
    }
    setRailSearchOpen(false);
    if (activation.kind === "message") {
      props.onOpenMessageMatch(activation.hit);
      props.onClose();
      return;
    }
    props.onNavigate({ kind: "session", sessionId: activation.session.id, openAtLatest: true });
    props.onClose();
  };

  const clearSearch = (): void => {
    messageSearchGenerationRef.current += 1;
    remoteMessageSearchGenerationRef.current += 1;
    setQuery("");
    setMessageMatches([]);
    setLocalPoolCapped(false);
    setRemoteMessagePages([]);
    setMessageSearchError(undefined);
    setRemoteMessageSearchError(undefined);
    setMessageSearchLoading(false);
    setRemoteMessageSearchLoading(false);
    setActiveSearchOptionKey(undefined);
  };

  const changeSearchQuery = (value: string): void => {
    const list = sessionListRef.current;
    if (searchContextAvailable && !searchPopupOpen && value.trim() !== "" && list !== null) {
      scrollBeforeSearchRef.current = { ownerKey: sessionSelectionOwnerKey, top: list.scrollTop };
    }
    if (value !== query) setActiveSearchOptionKey(undefined);
    setQuery(value);
  };

  const changeSearchMatchAll = (nextAll: boolean): void => {
    setMenuMatchAll(nextAll);
    if (!nextAll && parseConversationSearchQuery(query).all) {
      changeSearchQuery(setConversationSearchAll(query, false));
    }
  };

  useLayoutEffect(() => {
    const list = sessionListRef.current;
    const previous = scrollBeforeSearchRef.current;
    if (list === null || previous === undefined) return;
    if (searchPopupOpen) {
      list.scrollTop = 0;
      return;
    }
    scrollBeforeSearchRef.current = undefined;
    list.scrollTop = previous.ownerKey === sessionSelectionOwnerKey ? previous.top : 0;
  }, [normalizedQuery, searchPopupOpen, sessionSelectionOwnerKey]);

  const resetMessageSearchFilters = (): void => {
    setMenuMatchAll(false);
    if (parseConversationSearchQuery(query).all) {
      setQuery(setConversationSearchAll(query, false));
    }
    setMessageSearchStatus("all");
    setMessageSearchSource("list");
    setMessageSearchBackendId("all");
    setMessageSearchLastActivity("all");
    setMessageSearchProjects(lockedSearchTargetId === undefined ? "all" : [{ profileKey: localSearchProfileKey, projectId: lockedSearchTargetId }]);
  };

  const releaseSearchProject = (): void => {
    if (searchLock === undefined) return;
    setSearchLock(undefined);
    setMessageSearchProjects("all");
  };

  useLayoutEffect(() => {
    if (searchContextAvailable) return;
    clearSearch();
    setSearchLock(undefined);
    setMessageSearchProjects("all");
    if (messageSearchOwnerId !== props.sidebarOwnerId) {
      setMessageSearchOwnerId(props.sidebarOwnerId);
      setMenuMatchAll(false);
      setMessageSearchStatus("all");
      setMessageSearchSource("list");
      setMessageSearchBackendId("all");
      setMessageSearchLastActivity("all");
    }
  }, [messageSearchOwnerId, props.sidebarOwnerId, searchContextAvailable]);

  const toggleMessageSearchProject = (project: RemoteSessionMessageSearchProject): void => {
    if (searchLock !== undefined) return;
    setMessageSearchProjects((current) => {
      if (typeof current === "string") return [project];
      const next = current.filter(candidate => !sameSearchProject(candidate, project));
      if (next.length === current.length) return [...current, project];
      return next.length === 0 ? "all" : next;
    });
  };

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>, inRailPopover = false): void => {
    if (event.nativeEvent.isComposing || event.key === "Process") return;
    const direction = event.key === "ArrowDown" ? "next"
      : event.key === "ArrowUp" ? "previous"
        : event.key === "Home" && (event.metaKey || event.ctrlKey) ? "first"
          : event.key === "End" && (event.metaKey || event.ctrlKey) ? "last"
            : undefined;
    if (direction !== undefined) {
      event.preventDefault();
      setActiveSearchOption(moveConversationSearchSelection(activeSearchOption, allSearchOptions.length, direction));
      return;
    }
    if (event.key === "Enter" && !event.repeat) {
      const selected = allSearchOptions[activeSearchOption];
      if (selected !== undefined) {
        event.preventDefault();
        activateSearchOption(selected);
      }
      return;
    }
    if (event.key === "Escape" && !event.repeat) {
      event.preventDefault();
      const filterMenu = inRailPopover ? railSearchFilterRef.current : searchFilterRef.current;
      if (filterMenu?.open === true) {
        filterMenu.open = false;
        return;
      }
      if (inRailPopover && query === "") {
        setRailSearchOpen(false);
        railSearchButtonRef.current?.focus({ preventScroll: true });
        return;
      }
      clearSearch();
    }
  };

  const openRemoteSessionInNewWindow = useCallback((
    profileId: string,
    session: MachineSessionCacheView,
    presence: MachinePresenceView,
    anchor?: SessionWindowMessageAnchor
  ): void => {
    if (presence !== "online") {
      notifySidebar(t("session.remoteActionsUnavailable"));
      return;
    }
    props.onOpenSessionWindow?.(fallbackSessionFromRemoteCache(session), {
      profileId,
      ...(anchor?.messageEventId === undefined ? {} : { messageEventId: anchor.messageEventId }),
      ...(anchor?.messageId === undefined ? {} : { messageId: anchor.messageId })
    });
  }, [notifySidebar, props.onOpenSessionWindow, t]);

  const applyRemoteSearchSessionPatch = useCallback((profileId: string, sessionId: string, patch: Partial<MachineSessionCacheView>): void => {
    const key = federatedSessionSearchKey(profileId, sessionId);
    setRemoteSearchPatches((current) => {
      const next = new Map(current);
      const existing = next.get(key);
      next.set(key, existing === undefined ? patch : { ...existing, ...patch });
      return next;
    });
  }, []);

  const markRemoteSearchSessionDeleted = useCallback((profileId: string, sessionId: string): void => {
    const key = federatedSessionSearchKey(profileId, sessionId);
    setRemoteDeletedKeys((current) => new Set(current).add(key));
  }, []);

  const handleRailSearchDragStart = useCallback((): void => {
    if (!railSearchOpen) return;
    if (railDragFrameRef.current !== undefined) cancelAnimationFrame(railDragFrameRef.current);
    railDragFrameRef.current = requestAnimationFrame(() => {
      railDragFrameRef.current = undefined;
      setRailSearchDragging(true);
    });
  }, [railSearchOpen]);

  const handleRailSearchDragEnd = useCallback((droppedInWindow: boolean): void => {
    if (railDragFrameRef.current !== undefined) {
      cancelAnimationFrame(railDragFrameRef.current);
      railDragFrameRef.current = undefined;
    }
    setRailSearchDragging(false);
    if (droppedInWindow) {
      setRailSearchOpen(false);
    }
  }, []);

  const toggleTarget = (targetId: string): void => {
    const next = new Set(sidebarLayout.collapsedProjectIds);
    if (next.has(targetId)) next.delete(targetId);
    else next.add(targetId);
    props.onSidebarOwnerLayoutChange({ collapsedProjectIds: [...next] });
  };

  const toggleDialogue = (): void => {
    props.onSidebarOwnerLayoutChange({ collapsedDialogue: !sidebarLayout.collapsedDialogue });
  };

  const reorderPinned = (visibleNewOrder: readonly string[]): void => {
    props.onSidebarOwnerLayoutChange({
      manualPinnedOrder: manualSidebarOrderAfterVisibleReorder(
        sidebarLayout.manualPinnedOrder,
        allPinnedIds,
        visibleNewOrder
      )
    });
  };

  const reorderProjects = (visibleNewOrder: readonly string[]): void => {
    props.onSidebarOwnerLayoutChange({
      manualProjectOrder: manualSidebarOrderAfterVisibleReorder(
        sidebarLayout.manualProjectOrder,
        allTargetIds,
        visibleNewOrder
      )
    });
  };

  const setProjectOrder = (projectOrder: SidebarLayout["projectOrder"]): void => {
    if (projectOrder === "activity") {
      props.onSidebarDisplayPreferencesChange({ projectOrder });
      return;
    }
    const visibleProjectIds = mainTargets
      .filter((target) => !target.archived)
      .map((target) => target.id);
    props.onSidebarDisplayPreferencesChange({ projectOrder });
    props.onSidebarOwnerLayoutChange({
      manualProjectOrder: sidebarLayout.manualProjectOrder.length > 0
        ? normalizeManualSidebarOrder(sidebarLayout.manualProjectOrder, allTargetIds)
        : manualSidebarOrderAfterVisibleReorder([], allTargetIds, visibleProjectIds)
    });
  };

  const loadDeleteSchedulePreview = (schedule: ScheduleView): void => {
    const generation = ++deleteSchedulePreviewGenerationRef.current;
    setDeleteSchedulePreview(undefined);
    setDeleteSchedulePreviewError(undefined);
    if (props.onPreviewScheduleDeletion === undefined) {
      setDeleteSchedulePreviewError(t("scheduler.deletePreviewFailed"));
      return;
    }
    void props.onPreviewScheduleDeletion(schedule).then((preview) => {
      if (deleteSchedulePreviewGenerationRef.current !== generation) return;
      setDeleteSchedulePreview(preview);
    }).catch((error: unknown) => {
      if (deleteSchedulePreviewGenerationRef.current !== generation) return;
      setDeleteSchedulePreviewError(error instanceof Error ? error.message : t("scheduler.deletePreviewFailed"));
    });
  };
  const requestDeleteSchedule = (schedule: ScheduleView): void => {
    setDeleteScheduleDisposition("keep");
    setDeleteScheduleOperationError(undefined);
    setDeleteSchedule({ schedule });
    loadDeleteSchedulePreview(schedule);
  };
  const closeDeleteSchedule = (): void => {
    if (deleteSchedulePending) return;
    deleteSchedulePreviewGenerationRef.current += 1;
    setDeleteSchedule(undefined);
  };
  const confirmDeleteSchedule = async (): Promise<void> => {
    const request = deleteSchedule;
    if (request === undefined || deleteSchedulePending || props.onDeleteSchedule === undefined || props.onPreviewScheduleDeletion === undefined) return;
    if (deleteSchedulePreview === undefined || deleteSchedulePreviewError !== undefined) return;
    setDeleteSchedulePending(true);
    setDeleteScheduleOperationError(undefined);
    try {
      if (deleteScheduleDisposition !== "keep") {
        const refreshed = await props.onPreviewScheduleDeletion(request.schedule);
        if (!sameScheduleDeletionPreview(deleteSchedulePreview, refreshed)) {
          setDeleteSchedulePreview(refreshed);
          return;
        }
      }
      await props.onDeleteSchedule(request.schedule, deleteScheduleDisposition);
      deleteSchedulePreviewGenerationRef.current += 1;
      setDeleteSchedule(undefined);
    } catch (error) {
      setDeleteScheduleOperationError(error instanceof Error ? error.message : t("error.unexpected"));
    } finally {
      setDeleteSchedulePending(false);
    }
  };

  const cancelRailClose = useCallback((): void => {
    if (railCloseTimerRef.current !== undefined) window.clearTimeout(railCloseTimerRef.current);
    railCloseTimerRef.current = undefined;
  }, []);
  const cancelRailProjectClose = useCallback((): void => {
    if (railProjectCloseTimerRef.current !== undefined) window.clearTimeout(railProjectCloseTimerRef.current);
    railProjectCloseTimerRef.current = undefined;
  }, []);
  const closeRailPanels = useCallback((restoreKeyboardFocus = false): void => {
    cancelRailClose();
    cancelRailProjectClose();
    setRailPanel(undefined);
    setRailPreview(undefined);
    if (!restoreKeyboardFocus) {
      railKeyboardReturnRef.current = undefined;
      return;
    }
    const returnTarget = railKeyboardReturnRef.current;
    railKeyboardReturnRef.current = undefined;
    window.requestAnimationFrame(() => {
      if (returnTarget?.isConnected === true && returnTarget.getClientRects().length > 0) returnTarget.focus({ preventScroll: true });
    });
  }, [cancelRailClose, cancelRailProjectClose]);
  const openRailSection = useCallback((section: SidebarRailPanelSection, trigger: HTMLButtonElement, source: SidebarRailOpenSource): void => {
    cancelRailClose();
    cancelRailProjectClose();
    setRailPreview(undefined);
    const openedViaKeyboard = source === "keyboard";
    if (openedViaKeyboard) railKeyboardReturnRef.current = trigger;
    const rect = trigger.getBoundingClientRect();
    setRailPanel(current => source === "hover" && current?.openedViaKeyboard === true ? current : {
      section,
      anchor: { right: rect.right, top: rect.top },
      trigger,
      openedViaKeyboard
    });
  }, [cancelRailClose, cancelRailProjectClose]);
  const scheduleRailClose = useCallback((): void => {
    if (railPanel?.openedViaKeyboard === true) return;
    cancelRailClose();
    railCloseTimerRef.current = window.setTimeout(() => closeRailPanels(), SIDEBAR_RAIL_PANEL_CLOSE_GRACE_MS);
  }, [cancelRailClose, closeRailPanels, railPanel?.openedViaKeyboard]);
  const openRailProject = useCallback((projectId: string, trigger: HTMLElement, source: SidebarRailOpenSource): void => {
    cancelRailClose();
    cancelRailProjectClose();
    const rect = trigger.getBoundingClientRect();
    setRailPanel((current) => current?.section !== "projects" || source === "hover" && current.openedViaKeyboard ? current : {
      ...current,
      projectId,
      projectAnchor: { right: rect.right, top: rect.top },
      projectOpenedViaKeyboard: source === "keyboard"
    });
  }, [cancelRailClose, cancelRailProjectClose]);
  const scheduleRailProjectClose = useCallback((): void => {
    if (railPanel?.openedViaKeyboard === true || railPanel?.projectOpenedViaKeyboard === true) return;
    cancelRailProjectClose();
    railProjectCloseTimerRef.current = window.setTimeout(() => setRailPanel((current) => current === undefined ? current : {
      ...current,
      projectId: undefined,
      projectAnchor: undefined,
      projectOpenedViaKeyboard: undefined
    }), SIDEBAR_RAIL_PANEL_CLOSE_GRACE_MS);
  }, [cancelRailProjectClose, railPanel?.openedViaKeyboard, railPanel?.projectOpenedViaKeyboard]);

  useEffect(() => () => {
    if (railCloseTimerRef.current !== undefined) window.clearTimeout(railCloseTimerRef.current);
    if (railProjectCloseTimerRef.current !== undefined) window.clearTimeout(railProjectCloseTimerRef.current);
  }, []);
  useEffect(() => {
    if (props.mode === "rail" && props.open) return;
    cancelRailClose();
    cancelRailProjectClose();
    setRailPanel(undefined);
    setRailPreview(undefined);
    railKeyboardReturnRef.current = undefined;
  }, [cancelRailClose, cancelRailProjectClose, props.mode, props.open]);
  useEffect(() => {
    if (railPanel?.section !== "projects") setShowAllRailProjects(false);
  }, [railPanel?.section]);
  useEffect(() => {
    if (railPanel === undefined) return;
    const ownerDocument = railPanel.trigger.ownerDocument;
    const ownerWindow = ownerDocument.defaultView;
    if (ownerWindow === null) return;
    const onPointerDown = (event: globalThis.MouseEvent): void => {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest(SIDEBAR_RAIL_PANEL_KEEPALIVE_SELECTOR) !== null) return;
      closeRailPanels();
    };
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      const activeElement = ownerDocument.activeElement;
      if (activeElement instanceof Element && activeElement.closest(".session-row__rename-input, .session-menu-popover, .session-project-menu-popover") !== null) return;
      event.preventDefault();
      closeRailPanels(true);
    };
    ownerDocument.addEventListener("mousedown", onPointerDown, true);
    ownerWindow.addEventListener("keydown", onKeyDown);
    const observer = railPanel.openedViaKeyboard || railPanel.projectOpenedViaKeyboard || typeof IntersectionObserver === "undefined" ? undefined : new IntersectionObserver((entries) => {
      if (entries.some((entry) => !entry.isIntersecting)) closeRailPanels();
    });
    observer?.observe(railPanel.trigger);
    return () => {
      ownerDocument.removeEventListener("mousedown", onPointerDown, true);
      ownerWindow.removeEventListener("keydown", onKeyDown);
      observer?.disconnect();
    };
  }, [closeRailPanels, railPanel]);
  useLayoutEffect(() => {
    if (railPanel?.openedViaKeyboard !== true) return;
    const level = railPanel.projectOpenedViaKeyboard === true && railPanel.projectId !== undefined ? "2" : "1";
    const frame = window.requestAnimationFrame(() => document
      .querySelector<HTMLElement>(`.sidebar-rail-panel[data-sidebar-rail-panel-level='${level}'] button, .sidebar-rail-panel[data-sidebar-rail-panel-level='${level}'] [tabindex]:not([tabindex='-1'])`)
      ?.focus({ preventScroll: true }));
    return () => window.cancelAnimationFrame(frame);
  }, [railPanel?.openedViaKeyboard, railPanel?.projectId, railPanel?.projectOpenedViaKeyboard, railPanel?.section]);

  const openRailProjectEntry = railPanel?.projectId === undefined
    ? undefined
    : railProjectEntries.find((entry) => entry.id === railPanel.projectId);
  const railProjectsIndicator = strongestSidebarRightStatus([
    ...railLocalProjectEntries.flatMap((entry) => entry.kind === "local"
      ? entry.sessions.map((session) => sidebarSessionIndicatorState(session, priorityContext))
      : []),
    ...railRemoteProjectEntries.flatMap((entry) => entry.kind === "remote"
      ? entry.sessions.map(remoteCachedStatus)
      : [])
  ]);
  const railDialoguesIndicator = strongestSidebarRightStatus([
    ...railDialogueSessions.map((session) => sidebarSessionIndicatorState(session, priorityContext)),
    ...railRemoteDialogueEntries.map(({ session }) => remoteCachedStatus(session))
  ]);
  const railDialogueBackend = dialogueBackends(snapshot.backends, snapshot.settings.backendSettings)[0];
  const openGroupSearch = (target?: TargetView): void => {
    closeRailPanels();
    clearSearch();
    setSearchLock(target ? { kind: "project", id: target.id }
      : { kind: "dialogue", ids: new Set(dialogueActions.map(session => session.id)) });
    setMessageSearchProjects(target ? [{ profileKey: localSearchProfileKey, projectId: target.id }] : "all");
    if (props.mode === "rail") {
      setRailSearchOpen(true);
      window.requestAnimationFrame(() => railSearchInputRef.current?.focus({ preventScroll: true }));
      return;
    }
    props.onExpand();
    window.requestAnimationFrame(() => props.searchInputRef.current?.focus({ preventScroll: true }));
  };
  const projectActions: SidebarProjectActions = {
    onSearchTarget: openGroupSearch,
    onSearchDialogues: () => openGroupSearch(),
    projectArtwork: props.projectArtwork,
    showArchived,
    allSessions: navigationSessions,
    onEditTarget: (target) => navigateAndClose({ kind: "projects", projectId: target.id }),
    onNewTaskInTarget: props.onNewTaskInTarget,
    onRenameTarget: props.onRenameTarget,
    onPinTarget: props.onPinTarget,
    onCopyTargetLink: props.onCopyTargetLink,
    getProjectArchivePreview: props.getProjectArchivePreview,
    onRemoveTarget: props.onRemoveTarget === undefined ? undefined : (target, confirm, returnFocus, archive) => {
      projectRemovalFocusRef.current?.cancel();
      const ownerDocument = confirm.ownerDocument;
      const ownerWindow = ownerDocument.defaultView;
      const dialog = confirm.closest("[role='alertdialog']");
      const members = new Set(snapshot.sessions.filter((session) => session.projectId === target.id).map((session) => session.id));
      if (ownerWindow !== null) {
        let frame: number | undefined;
        const ownsFocus = (): boolean => ownerDocument.activeElement === null || ownerDocument.activeElement === ownerDocument.body
          || ownerDocument.activeElement === returnFocus || dialog?.contains(ownerDocument.activeElement) === true;
        const visible = (element: HTMLElement): boolean => element.isConnected && element.getClientRects().length > 0
          && element.closest("[hidden], [aria-hidden='true'], [inert]") === null && !element.matches(":disabled");
        const request = {
          targetId: target.id, ownerId: props.sidebarOwnerId, profileId: props.machineControl?.activeProfile.id,
          generation: snapshot.generation, mode: props.mode,
          cancel: (): void => {
            if (frame !== undefined) ownerWindow.cancelAnimationFrame(frame);
            ownerDocument.removeEventListener("focusin", onFocus, true);
            ownerDocument.removeEventListener("pointerdown", onPointer, true);
            ownerWindow.removeEventListener("blur", request.cancel);
            ownerWindow.removeEventListener("pagehide", request.cancel);
            if (projectRemovalFocusRef.current === request) projectRemovalFocusRef.current = undefined;
          },
          complete: (): void => {
            if (frame !== undefined) return;
            frame = ownerWindow.requestAnimationFrame(() => {
              const shouldRestore = ownsFocus() && ownerDocument.visibilityState !== "hidden";
              request.cancel();
              if (!shouldRestore) return;
              const sidebar = sessionListRef.current?.closest(".sidebar");
              if (sidebar === null || sidebar === undefined) return;
              const roots = [sidebar, ...ownerDocument.querySelectorAll(".sidebar-rail-panel")];
              const member = roots.flatMap((root) => [...root.querySelectorAll<HTMLElement>("[data-session-id]:not([data-machine-profile])")])
                .find((element) => members.has(element.dataset.sessionId ?? "") && element.tabIndex >= 0 && visible(element));
              const dialogue = [...sidebar.querySelectorAll<HTMLElement>(".project-group--dialogue .project-group__header, [data-sidebar-rail-trigger='dialogues']")].find(visible);
              const search = sidebar.querySelector<HTMLElement>(".sidebar-search input");
              (member ?? dialogue ?? (search !== null && visible(search) ? search : undefined))?.focus({ preventScroll: true });
            });
          }
        };
        const onFocus = (): void => { if (!ownsFocus()) request.cancel(); };
        const onPointer = (event: globalThis.PointerEvent): void => {
          if (!(event.target instanceof Node) || dialog?.contains(event.target) !== true) request.cancel();
        };
        projectRemovalFocusRef.current = request;
        ownerDocument.addEventListener("focusin", onFocus, true);
        ownerDocument.addEventListener("pointerdown", onPointer, true);
        ownerWindow.addEventListener("blur", request.cancel);
        ownerWindow.addEventListener("pagehide", request.cancel);
      }
      props.onRemoveTarget?.(target, archive);
    },
    onTaskBatch: props.onTaskBatch,
    dialogueBatch: selectTaskBatch(t("nav.dialogue"), { case: "dialogue", value: true }, dialogueActions, !showArchived)
  };

  const localMainContent = <div className={cx("sidebar-main-view", `sidebar-view--${sidebarLayout.mainViewMode}`)}>
    <SessionCollectionSection
      title={t(sidebarLayout.status === "archived" ? "nav.archived" : "nav.unpinned")}
      sessions={recent}
      automationSchedules={snapshot.schedules}
      scheduleGroupOwnerId={props.sidebarOwnerId}
      scheduleGroupFoldIntent={scheduleGroupFoldIntent}
      onScheduleGroupExpansionChange={() => setScheduleGroupExpansionRevision((revision) => revision + 1)}
      targets={mainTargets}
      groupBy={sidebarLayout.groupBy}
      groupDialogue={sidebarLayout.groupDialogue}
      projectOrder={sidebarLayout.projectOrder}
      activeSessionId={activeSessionId}
      locale={props.locale}
      collapsedTargets={collapsedTargets}
      collapsedDialogue={sidebarLayout.collapsedDialogue}
      browsableTargetIds={browsableTargetIds}
      t={t}
      onToggleTarget={toggleTarget}
      onToggleDialogue={toggleDialogue}
      projectActions={projectActions}
      workspacePathFor={workspacePathFor}
      onReorderTargets={reorderProjects}
      reducedMotion={reducedMotion}
      priorityContext={priorityContext}
      sessionInfoFields={sidebarLayout.sessionInfoFields}
      projectNameFor={projectNameFor}
      environmentNameFor={environmentNameFor}
      automationNameFor={automationNameFor}
      pairedDraftSessionIds={props.pairedDraftSessionIds}
      sessionProfile={props.machineControl?.activeProfile}
      onOpenSchedule={openScheduleAndClose}
      onRunSchedule={props.onRunSchedule}
      onToggleSchedule={props.onToggleSchedule}
      onDeleteSchedule={requestDeleteSchedule}
      {...callbacks}
    />
  </div>;

  const inboxMainContent = inboxMode ? <div className={cx("sidebar-main-view", `sidebar-view--${sidebarLayout.mainViewMode}`)}>
    {taskInboxSections.map(section => {
      const entries = inboxGroups.get(section)!;
      const collapsed = sidebarLayout.collapsedInboxSections ?? [];
      return <SidebarInboxSection key={JSON.stringify([props.sidebarOwnerId, section])} title={t(`inbox.section.${section}`)} collapsed={collapsed.includes(section)}
        onToggle={() => props.onSidebarOwnerLayoutChange({ collapsedInboxSections: collapsed.includes(section)
          ? collapsed.filter(item => item !== section) : [...collapsed, section] })}
        empty={section === "inbox" ? t("inbox.empty") : undefined} t={t}>
        {entries.map(entry => {
          const task = entry.source.session;
          const pending = entry.kind === "remote" ? entry.pending : findOfflineInboxEntry(task, props.inboxOffline?.entries ?? []);
          const deadline = section !== "snoozed" ? undefined : task.snooze?.until === undefined ? t("inbox.indefinitely")
            : new Intl.DateTimeFormat(props.locale, { dateStyle: "medium", timeStyle: "short" }).format(task.snooze.until);
          const detail = [deadline, pending ? t("inbox.offlinePending") : undefined].filter(Boolean).join(" · ") || undefined;
          if (entry.kind === "remote") {
            const { cache, session } = entry.row;
            const presence = props.machineControl?.presenceByProfile[cache.profileId] ?? "offline";
            const canAct = (presence === "online" || entry.offlineReady) && props.machineControl?.onInboxChoice !== undefined && section !== "working" && !pending;
            const canSnooze = canAct && !task.archived && task.inboxSnoozeAllowed;
            const canFinish = canAct && !task.completionBlocked && (task.archived ? presence === "online" && !task.collaborationWorker : (task.inboxSnoozeAllowed || task.inboxCompletion?.keepOpen)
              && task.state !== "running" && task.state !== "retrying" && (!!task.inboxCompletion || !(task.pinned || entry.source.subscribed) || entry.source.unread));
            const canCancel = pending && !pending.sent && props.machineControl?.onCancelInboxChoice !== undefined;
            return <RemoteMachineSessionRow key={remoteInboxRowKey(entry)} cache={cache} session={session} inboxDetail={detail}
              showPinnedIdentity presence={presence} locale={props.locale} t={t} sessionInfoFields={listLayout.sessionInfoFields} scheduleShortcut={remoteScheduleFor(cache, session)}
              onOpen={(profileId, sessionId) => { props.machineControl?.onOpenCachedSession(profileId, sessionId); props.onClose(); }}
              inboxActions={(canSnooze || canFinish || canCancel) && <div className="session-row__actions">
                {canSnooze && <IconButton className="session-row__quick-archive" label={t(section === "snoozed" ? "inbox.wake" : "inbox.snooze")}
                  onClick={() => section === "snoozed" ? chooseRemoteInbox(entry, "wake")
                    : setRemoteSnoozeKey({ owner: props.sidebarOwnerId, row: remoteInboxRowKey(entry) })}><Clock aria-hidden="true" /></IconButton>}
                {canFinish && <IconButton className="session-row__quick-archive" label={t(task.archived ? "session.unarchive" : task.inboxCompletion?.showCompleted ? "inbox.reopen" : "inbox.done")}
                  onClick={() => chooseRemoteInbox(entry, task.archived ? "unarchive" : task.inboxCompletion?.showCompleted ? "reopen" : "complete")}>
                  {task.archived || task.inboxCompletion?.showCompleted ? <Undo2 aria-hidden="true" /> : <Check aria-hidden="true" />}
                </IconButton>}
                {canCancel && <IconButton className="session-row__quick-archive" label={t("common.cancel")}
                  onClick={() => props.machineControl?.onCancelInboxChoice?.(entry.profile, pending.operationId)}><X aria-hidden="true" /></IconButton>}
              </div>}
              onOpenNewWindow={props.onOpenSessionWindow === undefined ? undefined : openRemoteSessionInNewWindow} />;
          }
          const { session, subscribed, unread, unreadActivityAt } = entry.source;
          const done = props.onCompleteInboxTask;
          const running = session.state === "running" || session.state === "retrying";
          const canComplete = done !== undefined && !session.completionBlocked && !pending && section !== "working" && (session.archived ? !session.collaborationWorker && !props.inboxOffline
            : (session.inboxSnoozeAllowed || session.inboxCompletion?.keepOpen) && !running && (!!session.inboxCompletion || !(session.pinned || subscribed) || unread));
          return <SessionRow key={session.id} session={session} active={activeSessionId === session.id} locale={props.locale} t={t}
            targetName={projectNameFor(session) ?? t("nav.dialogue")} priorityContext={priorityContext} sessionInfoFields={listLayout.sessionInfoFields}
            sessionProfile={props.machineControl?.activeProfile} pairedDraftSessionIds={props.pairedDraftSessionIds}
            projectNameFor={projectNameFor} environmentNameFor={environmentNameFor} automationNameFor={automationNameFor}
            inboxDetail={detail}
            inboxCancel={pending && !pending.sent ? () => props.inboxOffline?.cancel(pending.operationId) : undefined}
            inboxMode inboxComplete={canComplete ? () => done(session, subscribed, Math.max(session.updatedAt, unreadActivityAt ?? 0)) : undefined}
            {...callbacks} />;
        })}
      </SidebarInboxSection>;
    })}
  </div> : null;

  const railPopoverActive = props.open && props.mode === "rail" && railSearchOpen;

  const renderSearchBar = (
    inputRef: RefObject<HTMLInputElement | null>,
    filterRef: RefObject<HTMLDetailsElement | null>,
    inRailPopover: boolean,
    ownsActiveIds: boolean
  ): JSX.Element => (
    <div className="sidebar-search">
      {messageSearchProjects === "pinned"
        ? <PinnedSearchChip
            t={t}
            onRemove={() => {
              setMessageSearchProjects("all");
              inputRef.current?.focus();
            }}
          />
        : <Search aria-hidden="true" />}
      {lockedSearchTarget !== undefined && <span className="conversation-search__project-lock">
        <span title={lockedSearchTarget.name}>{lockedSearchTarget.name}</span>
        <IconButton label={t("nav.searchProjectUnlock", { name: lockedSearchTarget.name })} onClick={() => {
          releaseSearchProject();
          inputRef.current?.focus();
        }}><X aria-hidden="true" /></IconButton>
      </span>}
      {ownsActiveIds && <label className="sr-only" htmlFor="conversation-search-input">{t("nav.searchTasks")}</label>}
      <input
        id={ownsActiveIds ? "conversation-search-input" : undefined}
        ref={inputRef}
        type="search"
        role="combobox"
        aria-label={ownsActiveIds ? undefined : t("nav.searchTasks")}
        aria-autocomplete="list"
        aria-expanded={searchPopupOpen}
        aria-controls={ownsActiveIds && searchPopupOpen ? "conversation-search-results" : undefined}
        aria-activedescendant={ownsActiveIds ? activeSearchDescendant : undefined}
        value={query}
        onChange={(event) => changeSearchQuery(event.target.value)}
        onKeyDown={(event) => handleSearchKeyDown(event, inRailPopover)}
        placeholder={lockedSearchTarget === undefined ? t("nav.searchTasks") : t("nav.searchProjectPlaceholder", { name: lockedSearchTarget.name })}
      />
      {query !== "" && <IconButton className="conversation-search__clear" label={t("nav.clearSearch")} onClick={() => { clearSearch(); inputRef.current?.focus(); }}><X aria-hidden="true" /></IconButton>}
      <details ref={filterRef} className="conversation-search-filter" onKeyDown={(event) => {
        if (event.key !== "Escape" || event.repeat) return;
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.open = false;
        inputRef.current?.focus();
      }}>
        <TipSummary label={messageSearchFilterAria} tip={t("nav.searchFilter")}>
          <SlidersHorizontal aria-hidden="true" />
          {messageSearchActiveFilterCount > 0 && <span className="conversation-search-filter__dot" aria-hidden="true" />}
        </TipSummary>
        <div className="conversation-search-filter__menu" role="group" aria-label={t("nav.searchFilter")}>
          <div className="conversation-search-filter__header">
            <strong>{t("nav.searchFilter")}</strong>
            {messageSearchActiveFilterCount > 0 && <button type="button" onClick={resetMessageSearchFilters}>{t("nav.searchFilterReset")}</button>}
          </div>
          <div className="conversation-search-filter__field">
            <label>
              <span>{t("nav.searchKeywords")}</span>
              <SelectControl
                value={effectiveMatchAll ? "all" : "any"}
                onChange={(event) => changeSearchMatchAll(event.target.value === "all")}
              >
                <option value="any">{t("nav.searchKeywordsAny")}</option>
                <option value="all">{t("nav.searchKeywordsAll")}</option>
              </SelectControl>
            </label>
            <p className="conversation-search-filter__help">{t("nav.searchKeywordsHelp")}</p>
          </div>
          <label>
            <span>{t("nav.searchSort")}</span>
            <SelectControl value={props.messageSearchSort} onChange={(event) => props.onMessageSearchSortChange(event.target.value as ConversationSearchSort)}>
              <option value="relevance">{t("nav.searchSortRelevance")}</option>
              <option value="activityDesc">{t("nav.searchSortNewest")}</option>
              <option value="activityAsc">{t("nav.searchSortOldest")}</option>
            </SelectControl>
          </label>
          <label>
            <span>{t("nav.searchStatus")}</span>
            <SelectControl value={messageSearchStatus} onChange={(event) => setMessageSearchStatus(event.target.value as ConversationSearchStatusFilter)}>
              <option value="active">{t("nav.searchStatusActive")}</option>
              <option value="archived">{t("nav.searchStatusArchived")}</option>
              <option value="all">{t("nav.searchStatusAll")}</option>
            </SelectControl>
          </label>
          <label>
            <span>{t("nav.searchSource")}</span>
            <SelectControl
              value={messageSearchSource === "list" && inheritedSource === undefined ? "all"
                : typeof messageSearchSource === "string" ? messageSearchSource : `instance:${selectedInstallation}`}
              onChange={event => {
                const value = event.target.value;
                const next = value === "list" || value === "all" || value === "ordinary" || value === "plugins"
                  ? value : searchSources[Number(value.slice("instance:".length))]?.source;
                if (next !== undefined) setMessageSearchSource(next === "all" && !inheritedSource ? "list" : next);
              }}
            >
              {inheritedSource !== undefined && <option value="list">{t("nav.searchSourceList", { source: inheritedLabel })}</option>}
              <option value="all">{t("nav.searchSourceAll")}</option>
              <option value="ordinary">{t("nav.searchSourceOrdinary")}</option>
              <option value="plugins">{t("nav.searchSourcePlugins")}</option>
              {typeof messageSearchSource === "object" && !installationAvailable && <option value="instance:-1" disabled>{sourceLabel}</option>}
              {searchSources.map(({ label, source }, index) => <option
                key={JSON.stringify([source.profileKey, source.installationId])} value={`instance:${index}`}
              >{label}</option>)}
            </SelectControl>
          </label>
          <fieldset className="conversation-search-filter__projects" disabled={searchLock !== undefined}>
            <legend>{t("nav.searchProjects")}</legend>
            <div className="conversation-search-filter__project-list">
              <label>
                <CheckboxControl checked={remotePinsOnly} onChange={() => setMessageSearchProjects(remotePinsOnly ? "all" : "pinned")} />
                <span>{t("nav.searchPinnedOnly")}</span>
              </label>
              <label>
                <CheckboxControl checked={!searchingDialogues && messageSearchProjects === "all"} onChange={() => setMessageSearchProjects("all")} />
                <span>{t("nav.searchProjectsAll")}</span>
              </label>
              {visibleTargets.map((target) => <label key={target.id}>
                <CheckboxControl
                  checked={localSearchProjectIds !== "all" && localSearchProjectIds.includes(target.id)}
                  onChange={() => toggleMessageSearchProject({ profileKey: localSearchProfileKey, projectId: target.id })}
                />
                <span title={target.name}>{target.name}</span>
                <small>{navigationSessions.filter((session) => session.projectId === target.id).length}</small>
              </label>)}
              {remoteSearchProjects.map(({ project, name, machineName, sessionIds }) => <label key={JSON.stringify([project.profileKey, project.projectId])}>
                <CheckboxControl
                  checked={typeof messageSearchProjects !== "string" && messageSearchProjects.some(candidate => sameSearchProject(candidate, project))}
                  onChange={() => toggleMessageSearchProject(project)}
                />
                <span title={`${name} · ${machineName}`}>{name} · {machineName}</span>
                <small>{sessionIds.length}</small>
              </label>)}
            </div>
          </fieldset>
          <label>
            <span>{t("nav.searchAgent")}</span>
            <SelectControl value={messageSearchBackendId} onChange={(event) => setMessageSearchBackendId(event.target.value)}>
              <option value="all">{t("nav.searchAgentAll")}</option>
              {snapshot.backends.map((backend) => <option key={backend.id} value={backend.id}>{backend.name}</option>)}
            </SelectControl>
          </label>
          <label>
            <span>{t("nav.searchLastActivity")}</span>
            <SelectControl value={messageSearchLastActivity} onChange={(event) => setMessageSearchLastActivity(event.target.value as ConversationSearchLastActivityFilter)}>
              <option value="1d">{t("nav.searchLastActivity1d")}</option>
              <option value="3d">{t("nav.searchLastActivity3d")}</option>
              <option value="7d">{t("nav.searchLastActivity7d")}</option>
              <option value="30d">{t("nav.searchLastActivity30d")}</option>
              <option value="all">{t("nav.searchLastActivityAll")}</option>
            </SelectControl>
          </label>
        </div>
      </details>
    </div>
  );

  const renderSearchPopup = (ownsActiveIds: boolean, inRailPopover: boolean): JSX.Element => (
    <div id={ownsActiveIds ? "conversation-search-results" : undefined} className="conversation-search-popup" role="listbox" aria-label={t("nav.searchResults")}>
      {showPartialSearchDisclosure && <p className="sidebar-search__partial" role="status">{t("nav.searchMatchPartial")}</p>}
      {allSearchOptions.length > 0 && <div className="conversation-search-results">
        {props.partnerController && partnerMatches.map((option, index) => <PartnerSearchResult
          key={option.key} option={option} controller={props.partnerController!} t={t}
          id={ownsActiveIds ? searchOptionId(index) : undefined} selected={activeSearchOption === index}
          activate={() => activateSearchOption(option)} highlight={() => setActiveSearchOption(index)}
          onWindow={() => { setRailSearchOpen(false); props.onClose(); }}
          dragStart={inRailPopover ? handleRailSearchDragStart : undefined}
          dragEnd={inRailPopover ? handleRailSearchDragEnd : undefined} />)}
        {searchGroups.map((group) => group.kind === "remote" ? <RemoteMachineSearchResults
          key={group.key}
          result={group.result}
          options={group.options}
          optionOffset={group.optionOffset}
          activeOptionIndex={activeSearchOption}
          expandedSessionIds={expandedSearchSessions}
          query={requestQuery}
          locale={props.locale}
          t={t}
          ownsActiveIds={ownsActiveIds}
          liveProjectSources={props.machineControl?.liveProjectSources}
          profiles={props.machineControl?.profiles}
          onActivate={activateSearchOption}
          onActiveOptionChange={setActiveSearchOption}
          onOpenNewWindow={openRemoteSessionInNewWindow}
          onCopyTaskLink={(profileId, sessionId) => props.onCopyTaskLink?.(fallbackSessionFromRemoteCache(group.result.session, sessionId), profileId)}
          onReadRemoteSession={props.machineControl?.onReadSession}
          onRenameRemoteSession={props.machineControl?.onRenameSession}
          onMarkRemoteUnread={props.machineControl?.onMarkSessionUnread}
          onPinRemoteSession={props.machineControl?.onPinSession}
          onArchiveRemoteSession={props.machineControl?.onArchiveSession}
          onDeleteRemoteSession={props.machineControl?.onDeleteSession}
          onPatchRemoteSession={applyRemoteSearchSessionPatch}
          onDeleteRemoteSessionConfirmed={markRemoteSearchSessionDeleted}
          onNotice={notifySidebar}
          onDragSessionStart={inRailPopover ? handleRailSearchDragStart : undefined}
          onDragSessionEnd={inRailPopover ? handleRailSearchDragEnd : undefined}
        /> : <SearchResults
          key={group.key}
          results={[group.result]}
          optionOffset={group.optionOffset}
          query={requestQuery}
          activeSessionId={activeSessionId}
          activeOptionIndex={activeSearchOption}
          expandedSessionIds={expandedSearchSessions}
          keyPrefix={currentSearchProfileId}
          profile={props.machineControl?.activeProfile}
          locale={props.locale}
          t={t}
          ownsActiveIds={ownsActiveIds}
          callbacks={callbacks}
          onOpenNewWindow={(session, anchor) => {
            const activeId = props.machineControl?.activeProfile.id;
            const hasAnchor = anchor?.messageEventId !== undefined || anchor?.messageId !== undefined;
            if (!hasAnchor && activeId === undefined) {
              props.onOpenSessionWindow?.(session);
              return;
            }
            props.onOpenSessionWindow?.(session, {
              ...(activeId === undefined ? {} : { profileId: activeId }),
              ...(anchor?.messageEventId === undefined ? {} : { messageEventId: anchor.messageEventId }),
              ...(anchor?.messageId === undefined ? {} : { messageId: anchor.messageId })
            });
          }}
          onActivate={activateSearchOption}
          onActiveOptionChange={setActiveSearchOption}
          onDragSessionStart={inRailPopover ? handleRailSearchDragStart : undefined}
          onDragSessionEnd={inRailPopover ? handleRailSearchDragEnd : undefined}
        />)}
      </div>}
      {(messageSearchLoading || remoteMessageSearchLoading) && <p className="sidebar-search__status" role="status"><span className="conversation-search__spinner" aria-hidden="true" />{t("nav.searchingMessages")}</p>}
      {messageSearchError !== undefined && <p className="sidebar-search__status sidebar-search__status--error" role="alert">{messageSearchError}</p>}
      {remoteMessageSearchError !== undefined && <p className="sidebar-search__status sidebar-search__status--error" role="alert">{remoteMessageSearchError}</p>}
      {!messageSearchLoading && !remoteMessageSearchLoading && messageSearchError === undefined && remoteMessageSearchError === undefined && allSearchOptions.length === 0 && <p className="sidebar__empty">{t("nav.noMatchingTasks")}</p>}
    </div>
  );

  const projectNavigation: PaletteProjectNavigation = {
    canReveal,
    reveal: (targetId, stillVisible) => {
      if (!canReveal(targetId) || !stillVisible()) return;
      const revealPins = isPinnedProjectVisible(targetId) && sidebarLayout.collapsedPinned;
      if (revealPins || collapsedTargets.has(targetId)) props.onSidebarOwnerLayoutChange({
        ...(revealPins ? { collapsedPinned: false } : {}),
        ...(collapsedTargets.has(targetId) ? { collapsedProjectIds: sidebarLayout.collapsedProjectIds.filter(id => id !== targetId) } : {})
      });
      if (!isPinnedProjectVisible(targetId) && deviceLayerActive && localDeviceId && collapsedDeviceSections.has(localDeviceId)) toggleDeviceSection(localDeviceId);
      setPaletteReveal({ targetId, stillVisible });
    }
  };
  useImperativeHandle(props.projectNavigationRef, () => projectNavigation);
  return <>{props.renderTaskPalette?.(paletteScope, projectNavigation)}
  {extensionPlacementMenu !== undefined && <ExtensionPlacementMenu {...extensionPlacementMenu} t={t} onClose={() => setExtensionPlacementMenu(undefined)} />}<SidebarFrameBody
    t={t}
    railSearchButtonRef={railSearchButtonRef}
    railSearchHasPopup="dialog"
    railSearchExpanded={railPopoverActive}
    onNewTask={props.createTask}
    onSearch={() => {
      if (props.mode === "rail") {
        closeRailPanels();
        releaseSearchProject();
        const nextOpen = !railSearchOpen;
        setRailSearchOpen(nextOpen);
        if (nextOpen) {
          requestAnimationFrame(() => railSearchInputRef.current?.focus({ preventScroll: true }));
        }
        return;
      }
      releaseSearchProject();
      props.onExpand();
      requestAnimationFrame(() => props.searchInputRef.current?.focus());
    }}
    onHide={props.onHide}
    onExpand={props.onExpand}
    expandedBody={<>
        {props.machineControl !== undefined && <MachineSwitcherMenu
          {...props.machineControl}
          locale={props.locale}
          t={t}
        />}
        <div className="sidebar__primary">
          {renderSearchBar(props.searchInputRef, searchFilterRef, false, !railPopoverActive)}
        </div>

        <SidebarScrollAnchor list={sessionListRef} locating={!!location.current} label={t("a11y.sessions")}
          scope={JSON.stringify([sessionSelectionOwnerKey, snapshot.generation.toString(), activeSessionId, sidebarLayout.listMode])}
          disabled={!props.open || searchPopupOpen || !!location.current || !!paletteReveal}
          onContextMenu={(event) => {
          if (searchPopupOpen || !(event.target instanceof Element) || event.target.closest("button, a, input, select, textarea, summary, [role='button'], [role='menu']") !== null) return;
          event.preventDefault();
          setListSettingsContextMenuRequest({ x: event.clientX, y: event.clientY });
        }}>
        <SidebarLocationContext.Provider value={location.current}>
        <SidebarErrorBoundary {...props.recovery} taskList>
        {sidebarNotice !== undefined && props.onNotice === undefined && <p className="sidebar-search__notice" role="status">{sidebarNotice}</p>}
        {!searchPopupOpen && selectedSessions.length > 0 && <div className="sidebar-bulk-actions" role="status">
          <span><strong>{selectedSessions.length}</strong> {t("projects.tasks")}</span>
          <IconButton label={t("session.archive")} disabled={props.selectionPending || !selectedSessions.some(session => !session.archived)}
            disabledReason={t(props.selectionPending ? "session.selectionPending" : "session.selectionInactive")} onClick={archiveSelectedSessions}><Archive aria-hidden="true" /></IconButton>
          <IconButton label={t("session.delete")} disabled={props.selectionPending} disabledReason={t("session.selectionPending")} onClick={() => {
            const batch = takeVisibleBulkSelection();
            if (batch.length && !props.selectionPending) props.onBulkDelete?.(batch, settleSessionSelection);
          }}><Trash2 aria-hidden="true" /></IconButton>
          <IconButton label={t("common.dismiss")} disabled={props.selectionPending} disabledReason={t("session.selectionPending")} onClick={clearSessionSelection}><X aria-hidden="true" /></IconButton>
        </div>}
        {!searchPopupOpen && <SidebarListSettings
          layout={listLayout}
          targets={visibleTargets}
          hiddenProjectIds={hiddenProjectIds}
          backends={filterBackends}
          sessions={navigationSessions}
          pluginInstallations={searchSources}
          creatorChoices={sidebarCreatorChoices(props.partnerController, machineSelection)}
          activeContentFilterCount={activeContentFilterCount}
          deviceGroupingAvailable={remoteMachineCaches.length > 0}
          deviceStripAvailable={(props.machineControl?.profiles.length ?? 0) > 1}
          foldAction={inboxMode ? undefined : foldAction}
          contextMenuRequest={listSettingsContextMenuRequest}
          t={t}
          onContextMenuRequestHandled={() => setListSettingsContextMenuRequest(undefined)}
          onListModeChange={(listMode) => props.onSidebarDisplayPreferencesChange({ listMode })}
          onStatusChange={(status) => props.onSidebarDisplayPreferencesChange({ status })}
          onGroupByChange={(groupBy) => props.onSidebarDisplayPreferencesChange({ groupBy })}
          onGroupDialogueChange={(groupDialogue) => props.onSidebarDisplayPreferencesChange({ groupDialogue })}
          onGroupDeviceChange={(groupDevice) => props.onSidebarDisplayPreferencesChange({ groupDevice })}
          onShowDeviceStripChange={(showDeviceStrip) => props.onSidebarDisplayPreferencesChange({ showDeviceStrip })}
          onSortByChange={(sortBy) => props.onSidebarDisplayPreferencesChange({ sortBy })}
          onProjectOrderChange={setProjectOrder}
          onMainViewModeChange={(mainViewMode) => props.onSidebarDisplayPreferencesChange({ mainViewMode })}
          onProjectFilterToggle={(projectId) => updateListSourceFilters({
            projectFilter: toggleSidebarProjectFilter(listLayout.projectFilter, projectId)
          })}
          onProjectFilterReset={() => updateListSourceFilters({ projectFilter: "all" })}
          onSourceChange={(taskSource) => updateListSourceFilters({ taskSource })}
          onHideEmptyProjectsChange={canHideEmptyProjects ? (hideEmptyProjects) => updateListDisplayFilters({ hideEmptyProjects }) : undefined}
          onHideScheduledTasksChange={(hideScheduledTasks) => updateListSourceFilters({ hideScheduledTasks })}
          onHideMessagingTasksChange={(hideMessagingTasks) => updateListSourceFilters({ hideMessagingTasks })}
          onHideTaskCreatedChange={(hideTaskCreated) => updateListSourceFilters({ hideTaskCreated })}
          onCreatorsChange={(creators) => updateListSourceFilters({ creators })}
          onBackendChange={(backendId) => updateListDisplayFilters({ backendId })}
          onLastActivityChange={(lastActivity) => updateListDisplayFilters({ lastActivity })}
          onResetContentFilters={() => {
            const defaults = { backendId: "all", lastActivity: "all", ...(hideEmptyProjects ? { hideEmptyProjects: false } : {}) } as const;
            if (inboxMode) updateListDisplayFilters(defaults);
            else props.onSidebarDisplayPreferencesChange({ status: "active", ...defaults });
            updateListSourceFilters({ projectFilter: "all", taskSource: undefined,
              ...(listLayout.hideScheduledTasks ? { hideScheduledTasks: false } : {}),
              ...(listLayout.hideMessagingTasks ? { hideMessagingTasks: false } : {}),
              ...(listLayout.hideTaskCreated ? { hideTaskCreated: false } : {}),
              ...(listLayout.creators !== undefined ? { creators: undefined } : {}) });
          }}
          onLocateCurrentTask={locateCurrentTask}
          onToggleAllGroups={toggleAllVisibleGroups}
          onSessionInfoFieldToggle={(field) => props.onSidebarDisplayPreferencesChange({
            sessionInfoFields: toggleSidebarSessionInfoField(sidebarLayout.sessionInfoFields, field)
          })}
        />}
        {!searchPopupOpen && sidebarLayout.showDeviceStrip && props.machineControl && <MachineDeviceStrip {...props.machineControl} t={t} />}
        {searchPopupOpen && !railPopoverActive && renderSearchPopup(true, false)}
          <div hidden={searchPopupOpen}>
            {pinnedEntries.length > 0 && <PinnedSessionSection
              viewMode={sidebarLayout.pinnedViewMode}
              title={t("nav.pinned")}
              entries={pinnedEntries}
              collapsed={sidebarLayout.collapsedPinned === true}
              onToggle={() => props.onSidebarOwnerLayoutChange({ collapsedPinned: !sidebarLayout.collapsedPinned })}
              targets={snapshot.targets}
              activeSessionId={activeSessionId}
              locale={props.locale}
              t={t}
              onReorder={reorderPinned}
              onViewModeChange={(pinnedViewMode) => props.onSidebarDisplayPreferencesChange({ pinnedViewMode })}
              projectActions={projectActions}
              workspacePathFor={workspacePathFor}
              pinnedProjectNameFor={pinnedProjectNameFor}
              remotePresenceByProfile={props.machineControl?.presenceByProfile ?? {}}
              remoteScheduleFor={remoteScheduleFor}
              onOpenRemote={(profileId, sessionId) => {
                props.machineControl?.onOpenCachedSession(profileId, sessionId);
                props.onClose();
              }}
              onOpenRemoteNewWindow={props.onOpenSessionWindow === undefined ? undefined : (profileId, session, presence) => openRemoteSessionInNewWindow(profileId, session, presence)}
              collapsedTargets={collapsedTargets}
              onToggleTarget={toggleTarget}
              browsableTargetIds={browsableTargetIds}
              automationSchedules={snapshot.schedules}
              scheduleGroupOwnerId={props.sidebarOwnerId}
              scheduleGroupFoldIntent={scheduleGroupFoldIntent}
              onScheduleGroupExpansionChange={() => setScheduleGroupExpansionRevision((revision) => revision + 1)}
              onOpenSchedule={openScheduleAndClose}
              onRunSchedule={props.onRunSchedule}
              onToggleSchedule={props.onToggleSchedule}
              onDeleteSchedule={requestDeleteSchedule}
              reducedMotion={reducedMotion}
              priorityContext={priorityContext}
              sessionInfoFields={sidebarLayout.sessionInfoFields}
              projectNameFor={projectNameFor}
              environmentNameFor={environmentNameFor}
              automationNameFor={automationNameFor}
              pairedDraftSessionIds={props.pairedDraftSessionIds}
              sessionProfile={props.machineControl?.activeProfile}
              {...callbacks}
            />}
            {inboxMode ? inboxMainContent : deviceLayerActive && hasLocalRows && localDeviceId !== undefined
              ? <SidebarDeviceSection
                  profileId={localDeviceId}
                  name={props.machineControl?.activeProfile.name ?? t("machine.current")}
                  presence="current"
                  collapsed={collapsedDeviceSections.has(localDeviceId)}
                  t={t}
                  onToggle={() => toggleDeviceSection(localDeviceId)}
                >{localMainContent}</SidebarDeviceSection>
              : localMainContent}
          </div>
        {!searchPopupOpen && !inboxMode && props.machineControl !== undefined && remoteMachineCaches.length > 0 && <RemoteMachineSessionSections
          caches={remoteMachineCaches}
          entries={expandedRemoteMachineTasks}
          presenceByProfile={props.machineControl.presenceByProfile}
          grouped={sidebarLayout.groupDevice}
          collapsedProfileIds={collapsedDeviceSections}
          remoteScheduleFor={remoteScheduleFor}
          sessionInfoFields={sidebarLayout.sessionInfoFields}
          locale={props.locale}
          t={t}
          onToggleProfile={toggleDeviceSection}
          onOpen={(profileId, sessionId) => {
            props.machineControl?.onOpenCachedSession(profileId, sessionId);
            props.onClose();
          }}
          onOpenNewWindow={props.onOpenSessionWindow === undefined ? undefined : (profileId, session, presence) => openRemoteSessionInNewWindow(profileId, session, presence)}
        />}
        {!searchPopupOpen && props.partnerController && <ExtensionHostUiScope controller={props.partnerController} t={t}>
          <ExtensionHostUiSlot position="sidebar.navigation" t={t} />
          <ExtensionHostTaskPages t={t} />
        </ExtensionHostUiScope>}
        {!searchPopupOpen && props.partnerController && <ExtensionHostUiScope controller={props.partnerController} t={t}
          session={route.kind === "session" ? props.partnerController.state.snapshot.sessions.find(session =>
            session.id === route.sessionId && !session.pairedWorkerOrigin && !session.derivationOrigin?.sideChat) : undefined}>
          <ExtensionHostUiSlot position="sidebar.section" t={t} />
        </ExtensionHostUiScope>}
        {!searchPopupOpen && sidebarExtensions.length > 0 && <section className="sidebar-extension-shortcuts" aria-label={t("extensions.sidebar")}>
          <h2>{t("extensions.sidebar")}</h2>
          {sidebarExtensions.map((extension) => <button
            type="button"
            key={extension.id}
            data-extension-id={extension.id}
            className={cx(route.kind === "extensionMainView" && route.extensionId === extension.id && "is-active")}
            aria-current={route.kind === "extensionMainView" && route.extensionId === extension.id ? "page" : undefined}
            onClick={() => navigateAndClose({ kind: "extensionMainView", extensionId: extension.id })}
            onContextMenu={event => { event.preventDefault(); setExtensionPlacementMenu({ extensionId: extension.id, x: event.clientX, y: event.clientY, owner: inspectorLayoutOwner(props.machineControl?.activeProfile) }); }}
          ><ExtensionShortcutIcon extension={extension} /><span><strong>{extension.mainView?.title ?? extension.name}</strong><small>{extension.description}</small></span></button>)}
        </section>}
        <SidebarPartnerView.Provider key={props.sidebarOwnerId} value={props.partnerController ? partnerList : DEFAULT_SIDEBAR_PARTNER_LIST}>
          {withGroupNavigation(props.partnerController === undefined ? <SidebarConversationList t={t} /> : <SidebarPartners key={props.sidebarOwnerId} controller={props.partnerController} navigation={partnerNavigation} t={t} onClose={props.onClose}
            list={partnerList} change={partnerList => props.onSidebarOwnerLayoutChange({ partnerList })}
            renderTasks={sessions => <SidebarPlainSessionList sessions={sessions} activeSessionId={activeSessionId} locale={props.locale}
              t={t} priorityContext={priorityContext} sessionInfoFields={sidebarLayout.sessionInfoFields} projectNameFor={projectNameFor}
              environmentNameFor={environmentNameFor} automationNameFor={automationNameFor} pairedDraftSessionIds={props.pairedDraftSessionIds}
              sessionProfile={props.machineControl?.activeProfile} {...callbacks}
              onSelect={(session, modifiers) => { void partnerNavigation.confirm(session.id, current => callbacks.onSelect(current, modifiers)); }}
              onOpenSessionWindow={session => { void partnerNavigation.confirm(session.id, current => callbacks.onOpenSessionWindow(current)); }} />} />)}
        </SidebarPartnerView.Provider>
        {!searchPopupOpen && !inboxMode && pinnedEntries.length === 0 && !hasLocalRows && partnerNavigation.preview.length === 0
          && expandedRemoteMachineTasks.length === 0 && sidebarExtensions.length === 0 && <p className="sidebar__empty">{t("session.emptyBody")}</p>}
        </SidebarErrorBoundary>
        </SidebarLocationContext.Provider>
        </SidebarScrollAnchor>

        <nav className="sidebar__utility" aria-label={t("a11y.productNavigation")}>
        <button type="button" className={cx(route.kind === "taskInbox" && "is-active")} aria-current={route.kind === "taskInbox" ? "page" : undefined} onClick={() => navigateAndClose({ kind: "taskInbox" })}><Inbox aria-hidden="true" /><span>{t("inbox.title")}</span>{unreadInbox && <span className="notification-dot" />}</button>
        <button type="button" className={cx(route.kind === "projects" && "is-active")} onClick={() => navigateAndClose({ kind: "projects" })}><FolderKanban aria-hidden="true" /><span>{t("nav.projects")}</span><span className="nav-count">{snapshot.targets.filter((target) => !target.archived).length}</span></button>
        <button type="button" className={cx(route.kind === "partners" && "is-active")} onClick={() => navigateAndClose({ kind: "partners" })}><Bot aria-hidden="true" /><span>{t("nav.partners")}</span></button>
        <button type="button" className={cx(route.kind === "schedules" && "is-active")} onClick={() => navigateAndClose({ kind: "schedules" })}><CalendarClock aria-hidden="true" /><span>{t("nav.schedules")}</span><span className="nav-count">{snapshot.schedules.filter((schedule) => schedule.enabled).length}</span></button>
        <button type="button" className={cx(route.kind === "tools" && "is-active")} onClick={() => navigateAndClose({ kind: "tools" })}><Wrench aria-hidden="true" /><span>{t("nav.tools")}</span>{snapshot.diagnostics.length > 0 && <span className="notification-dot" />}</button>
        <button type="button" className={cx(route.kind === "settings" && "is-active")} onClick={() => navigateAndClose({ kind: "settings" })}><Settings aria-hidden="true" /><span>{t("nav.settings")}</span></button>
        <button type="button" className={cx("archive-toggle", showArchived && "is-active")} onClick={() => props.onSidebarDisplayPreferencesChange({ status: showArchived ? "active" : "archived" })}><Archive aria-hidden="true" /><span>{t("nav.archived")}</span></button>
        </nav>

      </>}
    railBody={<>
        <nav className="sidebar__rail-sessions" aria-label={t("a11y.sessions")}>
          <SidebarErrorBoundary {...props.recovery} taskList>
          <SortableList
            items={railPinnedEntries}
            getId={(entry) => entry.id}
            onReorder={reorderPinned}
            renderItem={(entry) => {
              const local = entry.kind === "session";
              const title = entry.session.name;
              const active = local && entry.session.id === activeSessionId;
              const indicator = local
                ? sidebarSessionIndicatorState(entry.session, priorityContext)
                : remoteCachedStatus(entry.session);
              const stateLabel = indicator === undefined
                ? sessionStateLabel(entry.session.state, t)
                : sidebarRightStatusLabel(indicator, t);
              const identity = local ? pinnedProjectNameFor(entry.session) : remotePinnedTaskLocation(entry.cache, entry.session, t);
              const showPreview = (tile: HTMLButtonElement): void => {
                const rect = tile.getBoundingClientRect();
                setRailPreview({ entry, location: identity, anchor: { right: rect.right, top: rect.top } });
              };
              return <button
                type="button"
                className={cx("sidebar__rail-pinned-tile", active && "is-active", !local && "is-remote")}
                data-session-id={entry.session.id}
                data-machine-profile={local ? undefined : entry.cache.profileId}
                aria-label={`${title} · ${identity} · ${stateLabel}`}
                aria-current={active ? "page" : undefined}
                onPointerEnter={event => showPreview(event.currentTarget)}
                onPointerLeave={() => setRailPreview(undefined)}
                onFocus={event => showPreview(event.currentTarget)}
                onBlur={() => setRailPreview(undefined)}
                onClick={() => {
                  setRailPreview(undefined);
                  closeRailPanels();
                  if (entry.kind === "session") callbacks.onSelect(entry.session);
                  else {
                    props.machineControl?.onOpenCachedSession(entry.cache.profileId, entry.session.id);
                    props.onClose();
                  }
                }}
              >
                <span className="sidebar__rail-pinned-icon">
                  <SidebarRightStatusIndicator status={indicator} active={active} className="sidebar-right-status--rail" t={t} />
                  {local ? entry.session.projectId === undefined ? <MessageSquare aria-hidden="true" />
                    : <FolderOpen aria-hidden="true" /> : <Laptop aria-hidden="true" />}
                </span>
                <span className="sidebar__rail-pinned-label">{sidebarRailPinnedLabel(title)}</span>
              </button>;
            }}
            reducedMotion={reducedMotion}
            filter="input, textarea, select, a, [data-no-drag]"
            className="sidebar__rail-pinned"
            rowClassName="sidebar__rail-pinned-row"
            role="list"
            ariaLabel={t("nav.pinned")}
          />
          {railPinnedEntries.length > 0 && <div className="sidebar__rail-section-divider" aria-hidden="true" />}
          {sidebarExtensions.map((extension) => <IconButton
            key={extension.id}
            className={cx("sidebar__rail-extension", route.kind === "extensionMainView" && route.extensionId === extension.id && "is-active")}
            label={extension.mainView?.title ?? extension.name}
            tip={extension.mainView?.title ?? extension.name}
            onClick={() => navigateAndClose({ kind: "extensionMainView", extensionId: extension.id })}
            onContextMenu={event => { event.preventDefault(); setExtensionPlacementMenu({ extensionId: extension.id, x: event.clientX, y: event.clientY, owner: inspectorLayoutOwner(props.machineControl?.activeProfile) }); }}
          ><ExtensionShortcutIcon extension={extension} /></IconButton>)}
          {sidebarExtensions.length > 0 && <div className="sidebar__rail-section-divider" aria-hidden="true" />}
          <div className="sidebar__rail-aggregates">
            <IconButton
              className={cx("sidebar__rail-aggregate", railPanel?.section === "projects" && "is-open")}
              data-sidebar-rail-trigger="projects"
              label={t("nav.projects")}
              tip={t("nav.projects")}
              tooltipOpen={railPanel?.section === "projects" ? false : undefined}
              aria-haspopup="menu"
              aria-expanded={railPanel?.section === "projects"}
              onPointerEnter={(event) => {
                if (railPanel?.section === "projects") cancelRailClose();
                else openRailSection("projects", event.currentTarget, "hover");
              }}
              onPointerLeave={scheduleRailClose}
              onClick={(event) => openRailSection("projects", event.currentTarget, event.detail === 0 ? "keyboard" : "pointer")}
            ><SidebarRightStatusIndicator status={railProjectsIndicator} active={false} className="sidebar-right-status--rail" t={t} /><FolderKanban aria-hidden="true" /></IconButton>
            <IconButton
              className={cx("sidebar__rail-aggregate", railPanel?.section === "dialogues" && "is-open")}
              data-sidebar-rail-trigger="dialogues"
              label={t("newTask.dialogues")}
              tip={t("newTask.dialogues")}
              tooltipOpen={railPanel?.section === "dialogues" ? false : undefined}
              aria-haspopup="menu"
              aria-expanded={railPanel?.section === "dialogues"}
              onPointerEnter={(event) => {
                if (railPanel?.section === "dialogues") cancelRailClose();
                else openRailSection("dialogues", event.currentTarget, "hover");
              }}
              onPointerLeave={scheduleRailClose}
              onClick={(event) => openRailSection("dialogues", event.currentTarget, event.detail === 0 ? "keyboard" : "pointer")}
            ><SidebarRightStatusIndicator status={railDialoguesIndicator} active={false} className="sidebar-right-status--rail" t={t} /><MessageSquare aria-hidden="true" /></IconButton>
          </div>
          </SidebarErrorBoundary>
        </nav>
        <nav className="sidebar__rail-utility" aria-label={t("a11y.productNavigation")}>
          <IconButton className={cx(route.kind === "taskInbox" && "is-active")} label={t("inbox.title")} onClick={() => navigateAndClose({ kind: "taskInbox" })}><Inbox aria-hidden="true" />{unreadInbox && <span className="notification-dot" />}</IconButton>
          {activeSession !== undefined && activeTarget !== undefined && browsableTargetIds.has(activeTarget.id) && <IconButton
            label={t("workspace.browseFiles", { name: activeTarget.name })}
            onClick={() => callbacks.onBrowseFiles(activeSession)}
          ><FolderOpen aria-hidden="true" /></IconButton>}
          <IconButton className={cx(route.kind === "partners" && "is-active")} label={t("nav.partners")} onClick={() => navigateAndClose({ kind: "partners" })}><Bot aria-hidden="true" /></IconButton>
          <IconButton className={cx(route.kind === "schedules" && "is-active")} label={t("nav.schedules")} onClick={() => navigateAndClose({ kind: "schedules" })}><CalendarClock aria-hidden="true" /></IconButton>
          <IconButton className={cx(route.kind === "tools" && "is-active")} label={t("nav.tools")} onClick={() => navigateAndClose({ kind: "tools" })}><Wrench aria-hidden="true" />{snapshot.diagnostics.length > 0 && <span className="notification-dot" />}</IconButton>
          <IconButton className={cx(route.kind === "settings" && "is-active")} label={t("nav.settings")} onClick={() => navigateAndClose({ kind: "settings" })}><Settings aria-hidden="true" /></IconButton>
          <IconButton className={cx(showArchived && "is-active")} label={t("nav.archived")} onClick={() => props.onSidebarDisplayPreferencesChange({ status: showArchived ? "active" : "archived" })}><Archive aria-hidden="true" /></IconButton>
        </nav>
      </>}
  />
    {railPreview !== undefined && <SidebarRailPreviewCard preview={railPreview} locale={props.locale} t={t} />}
    {railPanel !== undefined && <SidebarRailPanelShell
      anchor={railPanel.anchor}
      level={1}
      onPointerEnter={cancelRailClose}
      onPointerLeave={scheduleRailClose}
    >
      <div className="sidebar-rail-panel__header">
        <strong>{t(railPanel.section === "projects" ? "nav.projects" : "newTask.dialogues")}</strong>
        <small>{railPanel.section === "projects"
          ? railProjectEntries.length
          : railDialogueSessions.length + railRemoteDialogueEntries.length}</small>
        {railPanel.section === "dialogues" && railDialogueSessions.length > 0 && <IconButton
          label={t("nav.searchDialogues")} onClick={projectActions.onSearchDialogues}><Search aria-hidden="true" /></IconButton>}
        {railPanel.section === "dialogues" && props.onTaskBatch && railDialogueSessions.length > 0 && <IconButton
          label={t(showArchived ? "projects.unarchiveAll" : "projects.archiveAll")}
          disabled={railRemoteDialogueEntries.length > 0 || !projectActions.dialogueBatch.sessions.length}
          disabledReason={t(railRemoteDialogueEntries.length ? "nav.remoteDialogueBatch" : "projects.batchSkipped", projectActions.dialogueBatch.skipped)}
          onClick={() => { closeRailPanels(); props.onTaskBatch?.(projectActions.dialogueBatch); }}>
          {showArchived ? <ArchiveRestore aria-hidden="true" /> : <Archive aria-hidden="true" />}
        </IconButton>}
        {railPanel.section === "dialogues" && railDialogueBackend !== undefined && props.onNewDialogue !== undefined && <IconButton
          label={t("newTask.dialogue")}
          onClick={() => {
            closeRailPanels();
            props.onNewDialogue?.(railDialogueBackend.id);
          }}
        ><SquarePen aria-hidden="true" /></IconButton>}
      </div>
      <div className="sidebar-rail-panel__scroll">
        {railPanel.section === "projects" ? <>{railProjectsView.visibleItems.map((entry) => {
          const indicator = entry.kind === "local"
            ? sidebarGroupIndicatorState(entry.sessions, priorityContext)
            : strongestSidebarRightStatus(entry.sessions.map(remoteCachedStatus));
          const active = entry.kind === "local" && entry.sessions.some((session) => session.id === activeSessionId);
          if (entry.kind === "local") return <SidebarRailLocalProjectRow
            entry={entry}
            open={railPanel.projectId === entry.id}
            active={active}
            indicator={indicator}
            activeSessionId={activeSessionId}
            browsableTargetIds={browsableTargetIds}
            workspacePath={workspacePathFor(entry.target)}
            t={t}
            actions={projectActions}
            onBrowseFiles={callbacks.onBrowseFiles}
            onOpen={openRailProject}
            onPointerLeave={scheduleRailProjectClose}
            key={entry.id}
          />;
          return <div className={cx("sidebar-rail-project", railPanel.projectId === entry.id && "is-open", active && "is-active")} key={entry.id}>
            <button
              type="button"
              role="menuitem"
              className="sidebar-rail-project__main"
              aria-haspopup="menu"
              aria-expanded={railPanel.projectId === entry.id}
              onPointerEnter={(event) => openRailProject(entry.id, event.currentTarget, "hover")}
              onPointerLeave={scheduleRailProjectClose}
              onClick={(event) => openRailProject(entry.id, event.currentTarget, event.detail === 0 ? "keyboard" : "pointer")}
            >
              <FolderKanban aria-hidden="true" />
              <span title={entry.name}>{entry.name}</span>
              <SidebarRightStatusIndicator status={indicator} active={active} t={t} />
              <small>{entry.sessions.length}</small>
              <ChevronRight aria-hidden="true" />
            </button>
          </div>;
        })}{railProjectsView.overflowing && <button
          type="button"
          className="session-list-show-all"
          onClick={() => setShowAllRailProjects(true)}
        >{t("nav.showAllProjects", { count: railProjectsView.totalCount })}</button>}</> : <>
          <CollapsibleSessionRows
            sessions={railDialogueSessions}
            activeSessionId={activeSessionId}
            locale={props.locale}
            noDrag
            t={t}
            priorityContext={priorityContext}
            automationSchedules={snapshot.schedules}
            scheduleGroupOwnerId={`${props.sidebarOwnerId}:rail-dialogues`}
            scheduleGroupFoldIntent={scheduleGroupFoldIntent}
            onScheduleGroupExpansionChange={() => setScheduleGroupExpansionRevision((revision) => revision + 1)}
            onOpenSchedule={openScheduleAndClose}
            onRunSchedule={props.onRunSchedule}
            onToggleSchedule={props.onToggleSchedule}
            onDeleteSchedule={requestDeleteSchedule}
            sessionInfoFields={sidebarLayout.sessionInfoFields}
            projectNameFor={projectNameFor}
            environmentNameFor={environmentNameFor}
            automationNameFor={automationNameFor}
            pairedDraftSessionIds={props.pairedDraftSessionIds}
            sessionProfile={props.machineControl?.activeProfile}
            {...callbacks}
          />
          {railRemoteDialogueEntries.length > 0 && <ul className="sidebar-session-entry-list">{railRemoteDialogueEntries.map(({ cache, session }) => <RemoteMachineSessionRow
            cache={cache}
            session={session}
            presence={props.machineControl?.presenceByProfile[cache.profileId] ?? "offline"}
            locale={props.locale}
            t={t}
            sessionInfoFields={sidebarLayout.sessionInfoFields}
            scheduleShortcut={remoteScheduleFor(cache, session)}
            onOpen={(profileId, sessionId) => props.machineControl?.onOpenCachedSession(profileId, sessionId)}
            onOpenNewWindow={props.onOpenSessionWindow === undefined ? undefined : (profileId, remoteSession, presence) => openRemoteSessionInNewWindow(profileId, remoteSession, presence)}
            key={`${cache.profileId}:${session.id}`}
          />)}</ul>}
          {railDialogueSessions.length === 0 && railRemoteDialogueEntries.length === 0 && <p className="sidebar-rail-panel__empty">{t("session.emptyBody")}</p>}
        </>}
      </div>
    </SidebarRailPanelShell>}
    {railPanel?.projectAnchor !== undefined && openRailProjectEntry !== undefined && <SidebarRailPanelShell
      anchor={railPanel.projectAnchor}
      level={2}
      onPointerEnter={() => {
        cancelRailClose();
        cancelRailProjectClose();
      }}
      onPointerLeave={() => {
        scheduleRailProjectClose();
        scheduleRailClose();
      }}
    >
      <div className="sidebar-rail-panel__header">
        <strong title={openRailProjectEntry.name}>{openRailProjectEntry.name}</strong>
        <small>{openRailProjectEntry.sessions.length}</small>
        {openRailProjectEntry.kind === "local" && props.onNewTaskInTarget !== undefined && <IconButton
          label={t("workspace.createSession")}
          onClick={() => {
            closeRailPanels();
            props.onNewTaskInTarget?.(openRailProjectEntry.target);
          }}
        ><SquarePen aria-hidden="true" /></IconButton>}
        {openRailProjectEntry.kind === "local" && (() => {
          const browsableSession = openRailProjectEntry.sessions.find((session) => session.id === activeSessionId)
            ?? openRailProjectEntry.sessions[0];
          return browsableSession !== undefined && browsableTargetIds.has(openRailProjectEntry.target.id) ? <IconButton
            label={t("workspace.browseFiles", { name: openRailProjectEntry.name })}
            onClick={() => callbacks.onBrowseFiles(browsableSession)}
          ><FolderOpen aria-hidden="true" /></IconButton> : null;
        })()}
      </div>
      <div className="sidebar-rail-panel__scroll">
        {openRailProjectEntry.kind === "local" ? <CollapsibleSessionRows
          key={openRailProjectEntry.id}
          sessions={openRailProjectEntry.sessions}
          activeSessionId={activeSessionId}
          locale={props.locale}
          noDrag
          t={t}
          priorityContext={priorityContext}
          automationSchedules={snapshot.schedules}
          scheduleGroupOwnerId={`${props.sidebarOwnerId}:rail-project:${openRailProjectEntry.id}`}
          scheduleGroupFoldIntent={scheduleGroupFoldIntent}
          onScheduleGroupExpansionChange={() => setScheduleGroupExpansionRevision((revision) => revision + 1)}
          onOpenSchedule={openScheduleAndClose}
          onRunSchedule={props.onRunSchedule}
          onToggleSchedule={props.onToggleSchedule}
          onDeleteSchedule={requestDeleteSchedule}
          sessionInfoFields={sidebarLayout.sessionInfoFields}
          projectNameFor={projectNameFor}
          environmentNameFor={environmentNameFor}
          automationNameFor={automationNameFor}
          pairedDraftSessionIds={props.pairedDraftSessionIds}
          sessionProfile={props.machineControl?.activeProfile}
          {...callbacks}
          onSelect={(session) => callbacks.onSelect(session)}
        /> : <ul className="sidebar-session-entry-list">{openRailProjectEntry.sessions.map((session) => <RemoteMachineSessionRow
          cache={openRailProjectEntry.cache}
          session={session}
          presence={props.machineControl?.presenceByProfile[openRailProjectEntry.cache.profileId] ?? "offline"}
          locale={props.locale}
          t={t}
          sessionInfoFields={sidebarLayout.sessionInfoFields}
          scheduleShortcut={remoteScheduleFor(openRailProjectEntry.cache, session)}
          onOpen={(profileId, sessionId) => props.machineControl?.onOpenCachedSession(profileId, sessionId)}
          onOpenNewWindow={props.onOpenSessionWindow === undefined ? undefined : (profileId, remoteSession, presence) => openRemoteSessionInNewWindow(profileId, remoteSession, presence)}
          key={`${openRailProjectEntry.cache.profileId}:${session.id}`}
        />)}</ul>}
        {openRailProjectEntry.sessions.length === 0 && <p className="sidebar-rail-panel__empty">{t("session.emptyBody")}</p>}
      </div>
    </SidebarRailPanelShell>}
    {railPopoverActive && <RailConversationSearchPopover
      triggerRef={railSearchButtonRef}
      dragging={railSearchDragging}
      label={t("nav.searchTasks")}
      onClose={(restoreFocus) => {
        setRailSearchOpen(false);
        if (restoreFocus) railSearchButtonRef.current?.focus({ preventScroll: true });
      }}
      header={renderSearchBar(railSearchInputRef, railSearchFilterRef, true, true)}
      body={<>
        {sidebarNotice !== undefined && props.onNotice === undefined && <p className="sidebar-search__notice" role="status">{sidebarNotice}</p>}
        {searchPopupOpen && renderSearchPopup(true, true)}
      </>}
    />}
    <ScheduleDeleteDialog
      schedule={deleteSchedule?.schedule}
      disposition={deleteScheduleDisposition}
      generatedCount={deleteSchedulePreview?.generatedSessionIds.length}
      inflightCount={deleteSchedulePreview?.inflightCount}
      worktreeRemoval={deleteSchedulePreview?.worktreeRemoval}
      previewError={deleteSchedulePreviewError}
      operationError={deleteScheduleOperationError}
      pending={deleteSchedulePending}
      t={t}
      onDispositionChange={setDeleteScheduleDisposition}
      onRetryPreview={() => { if (deleteSchedule !== undefined) loadDeleteSchedulePreview(deleteSchedule.schedule); }}
      onClose={closeDeleteSchedule}
      onConfirm={() => void confirmDeleteSchedule()}
    />
    {remoteSnooze && <TaskSnoozeDialog session={remoteSnooze.source.session} t={t} locale={props.locale}
      onClose={() => setRemoteSnoozeKey(undefined)} onChoose={choice => {
        setRemoteSnoozeKey(undefined);
        chooseRemoteInbox(remoteSnooze, choice);
      }} />}
  </>;
}

function ExtensionPlacementMenu({ extensionId, x, y, t, onClose, owner }: { readonly extensionId: string; readonly x: number; readonly y: number; readonly t: Translator; readonly onClose: () => void; readonly owner?: string }): JSX.Element {
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    root.current?.querySelector<HTMLButtonElement>("button")?.focus();
    const pointer = (event: globalThis.MouseEvent): void => { if (!root.current?.contains(event.target as Node)) onClose(); };
    const key = (event: globalThis.KeyboardEvent): void => {
      if (event.key === "Escape") { event.preventDefault(); onClose(); }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault(); const items = [...(root.current?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
        const index = items.indexOf(document.activeElement as HTMLButtonElement); items[(index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
      }
    };
    document.addEventListener("mousedown", pointer, true); document.addEventListener("keydown", key, true);
    return () => { document.removeEventListener("mousedown", pointer, true); document.removeEventListener("keydown", key, true); };
  }, [onClose]);
  return createPortal(<div className="inspector-extension-menu" ref={root} role="menu" aria-label={t("extensions.mainView.title")}
    style={{ left: Math.max(8, Math.min(x, window.innerWidth - 220)), top: Math.max(8, Math.min(y, window.innerHeight - 180)) }}>
    {(["page", "sidebar", "window", "reset"] as const).map(mode => <button key={mode} type="button" role="menuitem" onClick={() => { openInspectorExtension(extensionId, mode, owner); onClose(); }}>{t(`inspector.plugin.${mode}`)}</button>)}
  </div>, document.body);
}

function SidebarRailPanelShell({ anchor, level, onPointerEnter, onPointerLeave, children }: {
  readonly anchor: SidebarRailPanelAnchor;
  readonly level: 1 | 2;
  readonly onPointerEnter: () => void;
  readonly onPointerLeave: () => void;
  readonly children: ReactNode;
}): JSX.Element {
  const panelRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ readonly left: number; readonly top: number }>();
  useLayoutEffect(() => {
    const panel = panelRef.current;
    const ownerWindow = panel?.ownerDocument.defaultView;
    if (panel === null || panel === undefined || ownerWindow === null || ownerWindow === undefined) return;
    const desiredLeft = anchor.right + (level === 1 ? 12 : 8);
    const desiredTop = anchor.top - 6;
    const updatePosition = (): void => {
      const left = Math.max(8, Math.min(desiredLeft, ownerWindow.innerWidth - panel.offsetWidth - 8));
      const top = Math.max(8, Math.min(desiredTop, ownerWindow.innerHeight - panel.offsetHeight - 8));
      setPosition((current) => current?.left === left && current.top === top ? current : { left, top });
    };
    updatePosition();
    const observer = typeof ownerWindow.ResizeObserver === "undefined" ? undefined : new ownerWindow.ResizeObserver(updatePosition);
    observer?.observe(panel, { box: "border-box" });
    ownerWindow.addEventListener("resize", updatePosition);
    return () => {
      observer?.disconnect();
      ownerWindow.removeEventListener("resize", updatePosition);
    };
  }, [anchor.right, anchor.top, level]);
  return createPortal(<div
    ref={panelRef}
    role="menu"
    className="sidebar-rail-panel"
    data-sidebar-rail-panel-level={level}
    style={{
      left: position?.left ?? anchor.right + (level === 1 ? 12 : 8),
      top: position?.top ?? anchor.top - 6,
      visibility: position === undefined ? "hidden" : undefined
    }}
    onPointerEnter={onPointerEnter}
    onPointerLeave={(event) => {
      const next = event.relatedTarget instanceof Element ? event.relatedTarget : null;
      if (level === 1 && next !== null && next.closest(SIDEBAR_RAIL_PANEL_KEEPALIVE_SELECTOR) !== null) return;
      if (level === 2 && next !== null && next.closest(".sidebar-rail-panel[data-sidebar-rail-panel-level='2'], .session-menu-popover, .session-project-menu-popover, [role='dialog'], [role='alertdialog']") !== null) return;
      onPointerLeave();
    }}
  >{children}</div>, document.body);
}

function SidebarRailPreviewCard({ preview, locale, t }: {
  readonly preview: SidebarRailPreviewState;
  readonly locale: string;
  readonly t: Translator;
}): JSX.Element {
  const cardRef = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState<number | undefined>(undefined);
  const { entry } = preview;
  const { session } = entry;
  const indicator = entry.kind === "remoteSession" ? remoteCachedStatus(entry.session) : undefined;
  const status = indicator === undefined ? sessionStateLabel(session.state, t) : sidebarRightStatusLabel(indicator, t);
  const summary = entry.kind === "session" ? entry.session.summary : undefined;
  const updatedAt = entry.kind === "session" ? entry.session.updatedAt : entry.session.lastActivityAt;
  useLayoutEffect(() => {
    const card = cardRef.current;
    const ownerWindow = card?.ownerDocument.defaultView;
    if (card === null || card === undefined || ownerWindow === null || ownerWindow === undefined) return;
    setTop(Math.max(8, Math.min(preview.anchor.top - 4, ownerWindow.innerHeight - card.offsetHeight - 8)));
  }, [preview.anchor.top]);
  return createPortal(<div
    ref={cardRef}
    role="tooltip"
    className="sidebar-rail-preview"
    style={{ left: preview.anchor.right + 10, top: top ?? preview.anchor.top - 4, visibility: top === undefined ? "hidden" : undefined }}
  >
    <strong>{session.name}</strong>
    {summary !== undefined && summary.trim() !== "" && <p>{summary}</p>}
    <small>{preview.location} · {status} · {formatRelativeTime(updatedAt, locale)}</small>
  </div>, document.body);
}

function sidebarRailPinnedLabel(title: string): string {
  const trimmed = title.trim();
  const latinWord = /^[A-Za-z0-9][A-Za-z0-9.-]*/u.exec(trimmed)?.[0];
  if (latinWord !== undefined && latinWord.length >= 2) return latinWord.slice(0, 7);
  return trimmed.slice(0, 4);
}

function strongestSidebarRightStatus(statuses: readonly (SidebarRightStatus | undefined)[]): SidebarRightStatus | undefined {
  const rank: Readonly<Record<SidebarRightStatus, number>> = { error: 0, awaiting: 1, running: 2, done: 3 };
  return statuses.filter((status): status is SidebarRightStatus => status !== undefined)
    .sort((left, right) => rank[left] - rank[right])[0];
}

function messageSearchWasAborted(signal: AbortSignal, error: unknown): boolean {
  return signal.aborted || (error instanceof DOMException && error.name === "AbortError");
}

export function sessionsForArchiveView(sessions: readonly SessionView[], showArchived: boolean): readonly SessionView[] {
  return sessionsForSidebarStatus(sessions, showArchived ? "archived" : "active");
}

export function sessionsForSidebarStatus(sessions: readonly SessionView[], status: SidebarLayout["status"], surface: "list" | "search" = "list"): readonly SessionView[] {
  return sessions.filter(session => visibleSidebarSession(session, status, surface));
}

function visibleSidebarSession(session: SessionView, status: SidebarLayout["status"], surface: "list" | "search"): boolean {
  return !session.hidden && !session.derivationOrigin?.sideChat && matchesTaskListStatus(session, status, surface);
}

interface SidebarRemoteSearchProject {
  readonly profileId: string;
  readonly project: RemoteSessionMessageSearchProject;
  readonly machineName: string;
  readonly name: string;
  readonly sessionIds: readonly string[];
  readonly epoch?: number;
}

function sameSearchProject(left: RemoteSessionMessageSearchProject, right: RemoteSessionMessageSearchProject): boolean {
  return left.profileKey === right.profileKey && left.projectId === right.projectId;
}

interface SidebarRemoteSearchScope {
  readonly profileId: string;
  readonly liveForList?: RemoteSearchLiveSource;
  readonly projects: readonly SidebarRemoteSearchProject[];
  readonly pinned: ReadonlySet<string>;
  readonly epoch?: number;
}

function sidebarRemoteSearchScopes(
  profiles: readonly ConnectionProfile[],
  caches: readonly MachineCacheView[],
  presence: Readonly<Record<string, MachinePresenceView>>,
  sources: readonly RemoteSearchLiveSource[]
): readonly SidebarRemoteSearchScope[] {
  return profiles.flatMap((profile): SidebarRemoteSearchScope[] => {
    const status = presence[profile.id];
    if (status === "accessDenied" || status === "identityMismatch") return [];
    const profileKey = remoteMachineProfileKey(profile);
    const base = { profileId: profile.id, machineName: profile.name };
    const live = status === "online" ? sources.find(source => remoteMachineProfileKey(source.profile) === profileKey) : undefined;
    if (live !== undefined) {
      const members = navigationProjectSessionIds(live.snapshot);
      const projects = live.snapshot.targets.filter(target => members.has(target.id)).map(target => ({
        ...base, project: { profileKey, projectId: target.id }, name: target.name,
        sessionIds: members.get(target.id) ?? [], epoch: live.epoch
      }));
      return [{ profileId: profile.id, projects, pinned: pinnedNavigationSessionIds(live.snapshot), epoch: live.epoch,
        ...(live.profile.deviceId === profile.deviceId ? { liveForList: live } : {}) }];
    }
    const cache = caches.find(candidate => candidate.profileId === profile.id && candidate.serverId === profile.serverId && candidate.origin === profile.origin);
    const projects = new Map<string, { readonly name: string; readonly sessionIds: string[] }>();
    for (const session of cache?.sessions ?? []) {
      if (!session.project) continue;
      const existing = projects.get(session.project.id);
      if (existing) existing.sessionIds.push(session.id);
      else projects.set(session.project.id, { name: session.project.name, sessionIds: [session.id] });
    }
    return [{ profileId: profile.id,
      projects: [...projects].map(([projectId, { name, sessionIds }]) => ({ ...base, project: { profileKey, projectId }, name, sessionIds })),
      pinned: new Set(cache?.sessions.filter(session => session.pinned || session.project?.pinned).map(session => session.id)) }];
  });
}

type SidebarSourceFilters = Pick<SidebarLayout, "taskSource" | "hideScheduledTasks" | "hideMessagingTasks" | "hideTaskCreated" | "creators">;
interface CreatorChoice { readonly creator: TaskCreator; readonly label: string }

function sidebarCreatorChoices(controller: AppController | undefined, selection: MachineSelection = "all"): CreatorChoice[] {
  const state = controller?.state;
  if (!state?.activeProfile || state.connectionState !== "connected") return [];
  const profiles = new Map((state.profiles ?? []).map(profile => [partnerSourceKey(profile), profile]));
  profiles.set(partnerSourceKey(state.activeProfile), state.activeProfile);
  return (state.partnerSources ?? []).flatMap(source => {
    const profile = profiles.get(source.key);
    if (!profile || profile.id !== source.profileId || source.status !== "online"
      || selection !== "all" && !selection.includes(profile.id)) return [];
    const profileScope = savedConnectionProfileKey(profile);
    return source.rows.filter(row => row.initializationState === "ready" && (row.lifecycle === "active" || row.lifecycle === "paused"))
      .map(row => ({ creator: { profileScope, partnerId: row.id }, label: row.displayName + " · " + profile.name }));
  });
}

function matchesListSource(session: SessionView, filters: SidebarSourceFilters, profileScope: string,
  creatorScope: string | undefined, awaiting: ReadonlySet<string>): boolean {
  if (filters.hideScheduledTasks && (session.listOrigin?.partnerRoutine
    || session.automationOrigin?.kind === "scheduler" && session.automationOrigin.scheduleId.trim() !== "")
    || filters.hideMessagingTasks && session.messagingOrigin === true) return false;
  if (filters.hideTaskCreated && session.listOrigin?.createdByTask) {
    const status = sidebarSessionIndicatorState(session, { awaitingSessionIds: awaiting });
    if (status !== "error" && status !== "awaiting" && session.state !== "waiting" && session.state !== "error") return false;
  }
  if (!matchesTaskCreator(filters.creators, creatorScope, session.listOrigin)) return false;
  const source = filters.taskSource;
  if (typeof source !== "object") return matchesSearchTaskSource(session, source);
  const original = session.taskSource;
  return !!original?.extensionId && source.some(item => item.profileScope === profileScope && item.installationId === original.installationId);
}

/** A cache cannot identify ordinary tasks. Only use the live projection for the
 * same selected, online profile, and never transfer a source across a moved row. */
function remoteListSourceMatcher(
  cache: MachineCacheView,
  live: RemoteSearchLiveSource | undefined,
  filters: SidebarSourceFilters
): (row: MachineSessionCacheView) => boolean {
  // A positive source selection needs proof. Hiding scheduled tasks alone
  // subtracts only a proven match, leaving unclassified/offline rows alone.
  const keepUnknown = filters.taskSource === undefined && (filters.creators === undefined || filters.creators === "none");
  if (!live || cache.profileId !== live.profile.id || cache.serverId !== live.profile.serverId || cache.origin !== live.profile.origin
    || cache.deviceId !== live.profile.deviceId || cache.cursor?.generation !== live.snapshot.generation.toString()) return () => keepUnknown;
  const projects = new Set(live.snapshot.targets.filter(target => !target.archived).map(target => target.id));
  const sessions = new Map(live.snapshot.sessions.map(session => [session.id, session] as const));
  const profileScope = JSON.stringify(remoteMachineProfileKey(live.profile));
  const creatorScope = savedConnectionProfileKey(live.profile);
  const awaiting = liveAwaitingSessionIds(live.snapshot);
  return row => {
    const session = sessions.get(row.id);
    if (!session || row.archived !== session.archived || row.pinned !== session.pinned
      || (row.backendId !== undefined && row.backendId !== session.backendId)
      || (row.inbox && (row.inbox.targetId !== session.targetId || row.inbox.generation !== session.generation.toString()))) return keepUnknown;
    const projectId = session.projectId !== undefined && projects.has(session.projectId) ? session.projectId : undefined;
    if (row.project !== undefined && row.project?.id !== projectId) return keepUnknown;
    return !session.hidden && !session.derivationOrigin?.sideChat && matchesListSource(session, filters, profileScope, creatorScope, awaiting);
  };
}

interface RemoteMachineSearchFilters {
  readonly taskSource?: SessionMessageSearchFiltersView["taskSource"];
  readonly status: ConversationSearchStatusFilter;
  readonly lastActivity: ConversationSearchLastActivityFilter;
  readonly backendFilterActive: boolean;
  readonly projectFilterActive: boolean;
  readonly projectSessions?: ReadonlyMap<string, ReadonlySet<string>>;
  readonly sort: ConversationSearchSort;
  readonly messageMatches?: readonly FederatedSessionMessageSearchMatchView[];
  /** Selected trusted profiles let live hits create rows before the cache refresh arrives. */
  readonly profiles?: readonly ConnectionProfile[];
  readonly liveSources?: readonly RemoteSearchLiveSource[];
  readonly patches?: ReadonlyMap<string, Partial<MachineSessionCacheView>>;
  readonly deletedKeys?: ReadonlySet<string>;
}

function liveRemoteSessionToCacheView(
  session: SessionView,
  targetsById: ReadonlyMap<string, TargetView>
): MachineSessionCacheView {
  const targetName = targetsById.get(session.targetId)?.name;
  const project = session.projectId === undefined ? undefined : targetsById.get(session.projectId);
  return {
    id: session.id,
    name: session.name,
    state: session.state,
    ...(targetName === undefined ? {} : { targetName }),
    backendId: session.backendId,
    project: project !== undefined && !project.archived
      ? { id: project.id, name: project.name, ...(project.pinned ? { pinned: true as const } : {}) }
      : null,
    pinned: session.pinned,
    archived: session.archived,
    ...(session.collaborationWorker || session.pairedWorkerOrigin ? { collaborationWorker: true } : {}),
    ...(session.pairedWorkerOrigin?.released ? { pairedWorkerOrigin: { released: true } } : {}),
    taskTags: session.taskTags ?? [],
    lastActivityAt: session.updatedAt
  };
}

function fallbackSessionFromRemoteCache(
  session: MachineSessionCacheView,
  overrideId = session.id
): SessionView {
  return {
    id: overrideId,
    backendId: session.backendId ?? "remote",
    targetId: session.project?.id ?? "remote",
    ...(session.project?.id === undefined ? {} : { projectId: session.project.id }),
    name: session.name,
    state: session.state,
    permissionMode: "ask",
    planMode: false,
    fastMode: false,
    pinned: session.pinned,
    archived: session.archived,
    ...(session.collaborationWorker ? { collaborationWorker: true } : {}),
    updatedAt: session.lastActivityAt ?? 0,
    generation: 1n
  };
}

export function projectRemoteMachineSearchResults(
  caches: readonly MachineCacheView[],
  presenceByProfile: Readonly<Record<string, MachinePresenceView>>,
  query: string,
  filters: RemoteMachineSearchFilters,
  now = Date.now()
): readonly RemoteMachineSearchResult[] {
  const trimmedQuery = query.trim();
  const normalizedQuery = trimmedQuery.toLocaleLowerCase();
  if (normalizedQuery === "") return [];
  const parsed = parseConversationSearchQuery(trimmedQuery);
  if (parsed.explicit && parsed.terms.length === 0) return [];
  const cutoff = filters.lastActivity === "all"
    ? undefined
    : now - (MESSAGE_SEARCH_ACTIVITY_DAYS[filters.lastActivity] * MESSAGE_SEARCH_DAY_MS);
  const cacheByProfile = new Map(caches.map((cache) => [cache.profileId, cache] as const));
  const profileById = new Map((filters.profiles ?? []).map((profile) => [profile.id, profile] as const));
  const liveByProfile = new Map((filters.liveSources ?? []).map((source) => [
    source.profile.id,
    {
      source,
      targetsById: new Map(source.snapshot.targets.map((target) => [target.id, target] as const)),
      // An ineligible live session must suppress a stale searchable cache row.
      sessionsById: new Map(source.snapshot.sessions.map((session) => [session.id, session] as const))
    }
  ] as const));
  const profilesAreBounded = filters.profiles !== undefined;
  const results = new Map<string, RemoteMachineSearchResult>();
  const cachedTitlesAllowed = !filters.backendFilterActive && (!filters.projectFilterActive || filters.projectSessions !== undefined);
  const inScope = (profileId: string, sessionId: string): boolean => {
    if (filters.projectFilterActive && !filters.projectSessions?.get(profileId)?.has(sessionId)) return false;
    if (filters.taskSource === undefined) return true;
    const profile = profileById.get(profileId);
    const live = liveByProfile.get(profileId);
    if (!profile || !live || presenceByProfile[profileId] !== "online") return false;
    const key = remoteMachineProfileKey(profile);
    if (key !== remoteMachineProfileKey(live.source.profile)) return false;
    return matchesSearchTaskSource(live.sessionsById.get(sessionId), filters.taskSource, key);
  };
  const resolveEffectiveRemoteSession = (
    profileId: string,
    expectedServerId: string | undefined,
    base: MachineSessionCacheView | undefined
  ): MachineSessionCacheView | undefined => {
    const live = presenceByProfile[profileId] === "online" ? liveByProfile.get(profileId) : undefined;
    const liveSession = live !== undefined && (expectedServerId === undefined || live.source.profile.serverId === expectedServerId) && base !== undefined
      ? live.sessionsById.get(base.id)
      : undefined;
    if (live && base?.pairedWorkerOrigin && !liveSession?.pairedWorkerOrigin?.released) return;
    if (liveSession && !visibleSidebarSession(liveSession, "all", "search")) return;
    const mergedBase = liveSession !== undefined && live !== undefined
      ? liveRemoteSessionToCacheView(liveSession, live.targetsById)
      : base;
    if (mergedBase === undefined) return undefined;
    const patch = filters.patches?.get(federatedSessionSearchKey(profileId, mergedBase.id));
    return patch === undefined ? mergedBase : { ...mergedBase, ...patch };
  };
  for (const cache of caches) {
    const presence = presenceByProfile[cache.profileId] ?? "offline";
    if (presence === "accessDenied" || presence === "identityMismatch") continue;
    const profile = profileById.get(cache.profileId);
    if (profile?.serverId !== undefined && cache.serverId !== profile.serverId) continue;
    if (filters.projectFilterActive && profile !== undefined && cache.origin !== profile.origin) continue;
    if (!cachedTitlesAllowed) continue;
    const machineMatch = !parsed.explicit && cache.name.toLocaleLowerCase().includes(normalizedQuery);
    for (const rawSession of cache.sessions) {
      const key = federatedSessionSearchKey(cache.profileId, rawSession.id);
      if (filters.deletedKeys?.has(key)) continue;
      const session = resolveEffectiveRemoteSession(cache.profileId, cache.serverId, rawSession);
      if (session === undefined || !matchesTaskListStatus(session, filters.status, "search")) continue;
      if (!inScope(cache.profileId, session.id)) continue;
      if (cutoff !== undefined && (session.lastActivityAt === undefined || session.lastActivityAt < cutoff)) continue;
      const explicitMatch = parsed.explicit ? matchExplicitConversationSearchText(session.name, parsed) : null;
      const nameMatch = parsed.explicit ? explicitMatch !== null : session.name.toLocaleLowerCase().includes(normalizedQuery);
      const targetMatch = !parsed.explicit && session.targetName?.toLocaleLowerCase().includes(normalizedQuery) === true;
      if (nameMatch || targetMatch || machineMatch) {
        results.set(key, {
          key: `remote:${cache.profileId}:${session.id}`,
          profileId: cache.profileId,
          machineName: cache.name,
          presence,
          session,
          source: "cache",
          reachable: presence === "online" || presence === "current",
          titleMatched: true,
          ...(explicitMatch === null ? {} : { titleRanges: explicitMatch.ranges }),
          hits: [],
          relevance: nameMatch ? 0 : targetMatch ? 2 : 3,
          score: explicitMatch?.score ?? 0,
          ...(session.lastActivityAt === undefined ? {} : { activityAt: session.lastActivityAt })
        });
      }
    }
  }

  const seenHits = new Set<string>();
  for (const contentMatch of filters.messageMatches ?? []) {
    if (contentMatch.source !== "live" || !contentMatch.reachable) continue;
    if (!inScope(contentMatch.profileId, contentMatch.match.sessionId)) continue;
    const profile = profileById.get(contentMatch.profileId);
    if (profilesAreBounded && profile === undefined) continue;
    const cache = cacheByProfile.get(contentMatch.profileId);
    const trustedServerId = profile?.serverId ?? cache?.serverId;
    const presence = presenceByProfile[contentMatch.profileId] ?? "offline";
    if (trustedServerId === undefined || trustedServerId !== contentMatch.serverId || presence !== "online") continue;
    const resultKey = federatedSessionSearchKey(contentMatch.profileId, contentMatch.match.sessionId);
    if (filters.deletedKeys?.has(resultKey)) continue;
    const hitIdentity = `${contentMatch.profileId}\u0000${contentMatch.match.sessionId}\u0000${contentMatch.match.eventId}`;
    if (seenHits.has(hitIdentity)) continue;
    seenHits.add(hitIdentity);
    const previous = results.get(resultKey);
    const cachedSession = cache?.serverId === trustedServerId && (!filters.projectFilterActive || profile === undefined || cache.origin === profile.origin)
      ? cache.sessions.find((session) => session.id === contentMatch.match.sessionId)
      : undefined;
    const liveEntry = liveByProfile.get(contentMatch.profileId);
    const liveSession = liveEntry?.source.profile.serverId === trustedServerId
      ? liveEntry.sessionsById.get(contentMatch.match.sessionId)
      : undefined;
    if (liveEntry && cachedSession?.pairedWorkerOrigin && !liveSession?.pairedWorkerOrigin?.released) continue;
    if (liveSession && !visibleSidebarSession(liveSession, "all", "search")) continue;
    const baseSession: MachineSessionCacheView | undefined = liveSession !== undefined && liveEntry !== undefined
      ? liveRemoteSessionToCacheView(liveSession, liveEntry.targetsById)
      : cachedSession;
    const patch = filters.patches?.get(resultKey);
    const candidateForStatus = baseSession === undefined
      ? (patch === undefined ? undefined : { archived: patch.archived ?? (filters.status === "archived") })
      : (patch === undefined ? baseSession : { ...baseSession, ...patch });
    if (candidateForStatus !== undefined && !matchesTaskListStatus(candidateForStatus, filters.status, "search")) continue;
    const activityAt = baseSession?.lastActivityAt ?? patch?.lastActivityAt ?? Math.max(previous?.activityAt ?? Number.NEGATIVE_INFINITY, contentMatch.match.createdAt);
    const fallbackSession: MachineSessionCacheView = baseSession ?? {
      id: contentMatch.match.sessionId,
      name: contentMatch.match.sessionId,
      state: "idle",
      pinned: false,
      archived: filters.status === "archived",
      taskTags: [],
      lastActivityAt: activityAt
    };
    const session: MachineSessionCacheView = patch === undefined ? fallbackSession : { ...fallbackSession, ...patch };
    const hits = [...(previous?.hits ?? []), contentMatch.match]
      .sort((left, right) => right.score - left.score || right.createdAt - left.createdAt || left.eventId.localeCompare(right.eventId));
    results.set(resultKey, {
      key: `remote:${contentMatch.profileId}:${contentMatch.match.sessionId}`,
      profileId: contentMatch.profileId,
      machineName: profile?.name ?? cache?.name ?? contentMatch.profileId,
      presence,
      session,
      source: previous?.titleMatched === true ? "cache" : "live",
      reachable: true,
      titleMatched: previous?.titleMatched ?? false,
      ...(previous?.titleRanges === undefined ? {} : { titleRanges: previous.titleRanges }),
      hits,
      relevance: previous?.relevance ?? 1,
      score: Math.max(previous?.score ?? Number.NEGATIVE_INFINITY, contentMatch.match.score),
      activityAt
    });
  }

  return [...results.values()].sort((left, right) => {
    const activity = filters.sort === "activityAsc"
      ? (left.activityAt ?? Number.MAX_SAFE_INTEGER) - (right.activityAt ?? Number.MAX_SAFE_INTEGER)
      : (right.activityAt ?? -1) - (left.activityAt ?? -1);
    return (filters.sort === "relevance" ? left.relevance - right.relevance : 0)
      || (filters.sort === "relevance" ? right.score - left.score : 0)
      || activity
      || left.machineName.localeCompare(right.machineName, undefined, { sensitivity: "base" })
      || left.session.name.localeCompare(right.session.name, undefined, { sensitivity: "base" })
      || left.key.localeCompare(right.key);
  });
}

export function projectRemoteMachineSearchOptions(
  caches: readonly MachineCacheView[],
  presenceByProfile: Readonly<Record<string, MachinePresenceView>>,
  query: string,
  filters: RemoteMachineSearchFilters,
  now = Date.now(),
  expandedSessionIds: ReadonlySet<string> = new Set()
): readonly RemoteMachineSearchOption[] {
  return flattenRemoteMachineSearchOptions(
    projectRemoteMachineSearchResults(caches, presenceByProfile, query, filters, now)
      .slice(0, CONVERSATION_SEARCH_RESULT_LIMIT),
    expandedSessionIds
  );
}

export function flattenRemoteMachineSearchOptions(
  results: readonly RemoteMachineSearchResult[],
  expandedSessionIds: ReadonlySet<string> = new Set(),
  maximumCollapsedHits = 3
): readonly RemoteMachineSearchOption[] {
  return results.flatMap((result) => {
    const visibleHits = expandedSessionIds.has(federatedSessionSearchKey(result.profileId, result.session.id))
      ? result.hits
      : result.hits.slice(0, Math.max(0, maximumCollapsedHits));
    const hiddenHitCount = result.hits.length - visibleHits.length;
    return [{
      ...result,
      kind: "remoteSession" as const
    }, ...visibleHits.map((match): RemoteMachineMessageSearchOption => ({
      key: `remote-message:${result.profileId}:${result.session.id}:${match.eventId}`,
      kind: "remoteMessage",
      profileId: result.profileId,
      machineName: result.machineName,
      presence: result.presence,
      session: result.session,
      source: "live",
      reachable: true,
      match
    })), ...(hiddenHitCount === 0 ? [] : [{
      key: `remote-expand:${result.profileId}:${result.session.id}`,
      kind: "remoteExpand" as const,
      profileId: result.profileId,
      machineName: result.machineName,
      presence: result.presence,
      session: result.session,
      source: "live" as const,
      reachable: true as const,
      hiddenHitCount
    }])];
  });
}

export function projectFederatedSidebarSearchGroups(
  localProfileId: string,
  localResults: readonly ConversationSearchResult[],
  remoteResults: readonly RemoteMachineSearchResult[],
  sort: ConversationSearchSort,
  maximumResults = CONVERSATION_SEARCH_RESULT_LIMIT
): readonly FederatedSidebarSearchGroup[] {
  const groups = new Map<string, FederatedSidebarSearchGroup>();
  for (const result of localResults) {
    const key = federatedSessionSearchKey(localProfileId, result.session.id);
    groups.set(key, { kind: "local", key, result });
  }
  for (const result of remoteResults) {
    const key = federatedSessionSearchKey(result.profileId, result.session.id);
    if (!groups.has(key)) groups.set(key, { kind: "remote", key, result });
  }
  return [...groups.values()].sort((left, right) => {
    const leftActivity = left.kind === "local" ? left.result.session.updatedAt : left.result.activityAt;
    const rightActivity = right.kind === "local" ? right.result.session.updatedAt : right.result.activityAt;
    const activity = sort === "activityAsc"
      ? (leftActivity ?? Number.MAX_SAFE_INTEGER) - (rightActivity ?? Number.MAX_SAFE_INTEGER)
      : (rightActivity ?? -1) - (leftActivity ?? -1);
    if (sort !== "relevance") return activity || left.key.localeCompare(right.key);
    const leftTitle = left.kind === "local" ? left.result.titleMatch !== null : left.result.titleMatched;
    const rightTitle = right.kind === "local" ? right.result.titleMatch !== null : right.result.titleMatched;
    const leftScore = left.result.score;
    const rightScore = right.result.score;
    return Number(rightTitle) - Number(leftTitle)
      || rightScore - leftScore
      || activity
      || left.key.localeCompare(right.key);
  }).slice(0, Math.max(0, maximumResults));
}

function federatedSessionSearchKey(profileId: string, sessionId: string): string {
  return `${profileId}\u0000${sessionId}`;
}

const MAX_SEARCH_PATH_HIGHLIGHT_RANGES = 8;
const RAIL_SEARCH_POPOVER_KEEPALIVE_SELECTOR = "[data-conversation-search-popover='true'], [data-rail-search-trigger='true'], .session-menu-popover, .session-project-menu-popover";
const OTHER_MODAL_DIALOG_SELECTOR = "[role='dialog']:not([data-conversation-search-popover='true']), [role='alertdialog']";

function PinnedSearchChip({ t, onRemove }: {
  readonly t: Translator;
  readonly onRemove: () => void;
}): JSX.Element {
  return <button
    type="button"
    className="conversation-search__pinned-chip"
    aria-label={t("nav.searchRemovePinned")}
    onClick={onRemove}
  >
    <span>{t("nav.pinned")}</span>
    <X aria-hidden="true" />
  </button>;
}

function RailConversationSearchPopover({ triggerRef, dragging, label, onClose, header, body }: {
  readonly triggerRef: RefObject<HTMLButtonElement | null>;
  readonly dragging: boolean;
  readonly label: string;
  readonly onClose: (restoreFocus: boolean) => void;
  readonly header: ReactNode;
  readonly body: ReactNode;
}): JSX.Element | null {
  const popoverRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ readonly left: number; readonly top: number }>();

  useLayoutEffect(() => {
    const trigger = triggerRef.current;
    const popover = popoverRef.current;
    const ownerWindow = trigger?.ownerDocument.defaultView;
    if (trigger === null || popover === null || ownerWindow === null || ownerWindow === undefined) return;
    const updatePosition = (): void => {
      const anchor = trigger.getBoundingClientRect();
      const desiredLeft = anchor.right + 8;
      const desiredTop = anchor.top - 4;
      const left = Math.max(8, Math.min(desiredLeft, ownerWindow.innerWidth - popover.offsetWidth - 12));
      const top = Math.max(8, Math.min(desiredTop, ownerWindow.innerHeight - popover.offsetHeight - 12));
      setPosition((current) => current?.left === left && current?.top === top ? current : { left, top });
    };
    updatePosition();
    const observer = typeof ownerWindow.ResizeObserver === "undefined" ? undefined : new ownerWindow.ResizeObserver(updatePosition);
    observer?.observe(popover, { box: "border-box" });
    ownerWindow.addEventListener("resize", updatePosition);
    return () => {
      observer?.disconnect();
      ownerWindow.removeEventListener("resize", updatePosition);
    };
  }, [triggerRef]);

  useEffect(() => {
    const trigger = triggerRef.current;
    const ownerDocument = trigger?.ownerDocument;
    const ownerWindow = ownerDocument?.defaultView;
    if (ownerDocument === undefined || ownerWindow === null || ownerWindow === undefined) return;
    const onPointerDown = (event: globalThis.PointerEvent): void => {
      if (dragging) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest(RAIL_SEARCH_POPOVER_KEEPALIVE_SELECTOR) !== null) return;
      if (ownerDocument.body.classList.contains("modal-open") || ownerDocument.querySelector(OTHER_MODAL_DIALOG_SELECTOR) !== null) return;
      onClose(false);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented || dragging) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest("[data-search-result-rename='true'], .session-menu-popover, .session-project-menu-popover, .conversation-search-filter[open]") !== null) return;
      if (ownerDocument.body.classList.contains("modal-open") || ownerDocument.querySelector(OTHER_MODAL_DIALOG_SELECTOR) !== null) return;
      event.preventDefault();
      onClose(true);
    };
    ownerDocument.addEventListener("pointerdown", onPointerDown, true);
    ownerWindow.addEventListener("keydown", onKeyDown);
    return () => {
      ownerDocument.removeEventListener("pointerdown", onPointerDown, true);
      ownerWindow.removeEventListener("keydown", onKeyDown);
    };
  }, [dragging, onClose, triggerRef]);

  const ownerDocument = triggerRef.current?.ownerDocument ?? (typeof document === "undefined" ? undefined : document);
  if (ownerDocument === undefined) return null;
  const fallbackRect = triggerRef.current?.getBoundingClientRect();
  return createPortal(<div
    ref={popoverRef}
    role="dialog"
    aria-label={label}
    data-conversation-search-popover="true"
    className={cx("rail-conversation-search-popover", dragging && "is-dragging")}
    style={{
      left: position?.left ?? ((fallbackRect?.right ?? 64) + 8),
      top: position?.top ?? Math.max(8, (fallbackRect?.top ?? 16) - 4)
    }}
    onContextMenu={(event) => event.stopPropagation()}
  >
    <div className="rail-conversation-search-popover__header">{header}</div>
    <div className="rail-conversation-search-popover__body">{body}</div>
  </div>, ownerDocument.body);
}

function writeSessionDragLink(
  transfer: DataTransfer, owner: Window | null, nativePreview: boolean,
  profile: ConnectionProfile | undefined, sessionId: string, label: string, anchor?: SessionWindowMessageAnchor
): void {
  if (!owner) return;
  const desktop = owner.jokoDesktop;
  if (desktop && (!profile?.serverId || !desktop.capabilities.includes("navigation.deepLinks"))) {
    if (!nativePreview) transfer.setData("text/plain", label);
    return;
  }
  try {
    const link = desktop
      ? buildPublicTaskLink({ sessionId, serverId: profile!.serverId, ...anchor })
      : sessionTaskLink(owner.location, sessionId, profile?.id, anchor);
    transfer.setData(SESSION_LINK_DRAG_MIME, link);
    if (!nativePreview) transfer.setData("text/plain", link);
  } catch {
    if (!nativePreview) transfer.setData("text/plain", label);
  }
}

function startSearchCardDrag(input: {
  readonly event: ReactDragEvent<HTMLElement>;
  readonly canDrag: boolean;
  readonly isRemote: boolean;
  readonly archived: boolean;
  readonly profile?: ConnectionProfile;
  readonly sessionId: string;
  readonly sessionName: string;
  readonly anchor?: SessionWindowMessageAnchor;
  readonly t: Translator;
  readonly onDragSessionStart?: () => void;
}): void {
  const { event, canDrag, isRemote, archived, profile, sessionId, sessionName, anchor, t, onDragSessionStart } = input;
  const profileId = profile?.id;
  event.stopPropagation();
  if (!canDrag) {
    event.preventDefault();
    return;
  }
  const dragRow = event.currentTarget;
  const ownerWindow = dragRow.ownerDocument.defaultView;
  const nativePreviewStarted = ownerWindow !== null && profileId !== undefined && startSessionWindowDragPreview({
    dataTransfer: event.dataTransfer,
    row: dragRow,
    profileId,
    sessionId,
    ...(anchor?.messageEventId === undefined ? {} : { messageEventId: anchor.messageEventId }),
    ...(anchor?.messageId === undefined ? {} : { messageId: anchor.messageId }),
    label: sessionName,
    hint: t("session.openNewWindow"),
    ownerWindow
  });
  try {
    if (nativePreviewStarted) event.dataTransfer.clearData();
    event.dataTransfer.effectAllowed = "copy";
    if (!isRemote && !archived) {
      event.dataTransfer.setData(SESSION_SPLIT_DRAG_TYPE, sessionId);
    }
    writeSessionDragLink(event.dataTransfer, ownerWindow, nativePreviewStarted, profile, sessionId, sessionName, anchor);
  } catch {
    cancelSessionWindowDragPreviewForSession(sessionId);
    dragRow.classList.remove("is-session-dragging");
    event.preventDefault();
    return;
  }
  if (!nativePreviewStarted) dragRow.classList.add("is-session-dragging");
  onDragSessionStart?.();
}

function finishSearchCardDrag(
  event: ReactDragEvent<HTMLElement>,
  onDragSessionEnd?: (droppedInWindow: boolean) => void
): void {
  event.stopPropagation();
  event.currentTarget.classList.remove("is-session-dragging");
  const ownerWindow = event.currentTarget.ownerDocument.defaultView;
  finishSessionWindowDragPreview(ownerWindow ?? undefined);
  onDragSessionEnd?.(event.dataTransfer.dropEffect !== "none");
}

function RemoteMachineSearchResults({
  result,
  options,
  optionOffset,
  activeOptionIndex,
  query,
  locale,
  t,
  ownsActiveIds,
  liveProjectSources,
  profiles,
  onActivate,
  onActiveOptionChange,
  onOpenNewWindow,
  onCopyTaskLink,
  onReadRemoteSession,
  onRenameRemoteSession,
  onMarkRemoteUnread,
  onPinRemoteSession,
  onArchiveRemoteSession,
  onDeleteRemoteSession,
  onPatchRemoteSession,
  onDeleteRemoteSessionConfirmed,
  onNotice,
  onDragSessionStart,
  onDragSessionEnd
}: {
  readonly result: RemoteMachineSearchResult;
  readonly options: readonly RemoteMachineSearchOption[];
  readonly optionOffset: number;
  readonly activeOptionIndex: number;
  readonly expandedSessionIds: ReadonlySet<string>;
  readonly query: string;
  readonly locale: string;
  readonly t: Translator;
  readonly ownsActiveIds: boolean;
  readonly liveProjectSources?: readonly RemoteSearchLiveSource[];
  readonly profiles?: readonly ConnectionProfile[];
  readonly onActivate: (option: RemoteMachineSearchOption) => void;
  readonly onActiveOptionChange: (index: number) => void;
  readonly onOpenNewWindow: (profileId: string, session: MachineSessionCacheView, presence: MachinePresenceView, anchor?: SessionWindowMessageAnchor) => void;
  readonly onCopyTaskLink: (profileId: string, sessionId: string) => void;
  readonly onReadRemoteSession?: (profileId: string, sessionId: string, signal?: AbortSignal) => Promise<SessionView | undefined>;
  readonly onRenameRemoteSession?: (profileId: string, sessionId: string, name: string) => Promise<void>;
  readonly onMarkRemoteUnread?: (profileId: string, session: SessionView) => Promise<void>;
  readonly onPinRemoteSession?: (profileId: string, sessionId: string, pinned: boolean) => Promise<void>;
  readonly onArchiveRemoteSession?: (profileId: string, sessionId: string, archived: boolean) => Promise<void>;
  readonly onDeleteRemoteSession?: (profileId: string, sessionId: string, deleteNative?: boolean) => Promise<void>;
  readonly onPatchRemoteSession: (profileId: string, sessionId: string, patch: Partial<MachineSessionCacheView>) => void;
  readonly onDeleteRemoteSessionConfirmed: (profileId: string, sessionId: string) => void;
  readonly onNotice: (message: string) => void;
  readonly onDragSessionStart?: () => void;
  readonly onDragSessionEnd?: (droppedInWindow: boolean) => void;
}): JSX.Element | null {
  const sessionOption = options[0];
  const hitOptions = options.filter((option): option is RemoteMachineMessageSearchOption => option.kind === "remoteMessage");
  const expandOption = options.find((option): option is RemoteMachineExpandSearchOption => option.kind === "remoteExpand");

  const cardButtonRef = useRef<HTMLButtonElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const renameContainerRef = useRef<HTMLDivElement>(null);
  const renameCommittedRef = useRef(false);
  const contextSeqRef = useRef(0);
  const [contextMenuRequest, setContextMenuRequest] = useState<SessionMenuContextRequest>();
  const [menuOpen, setMenuOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editValue, setEditValue] = useState(result.session.name);
  const [renamedQuery, setRenamedQuery] = useState<string>();
  const [hydrationState, setHydrationState] = useState<{
    readonly key: string;
    readonly status: "loading" | "ready" | "failed";
    readonly session?: SessionView;
  }>();
  const [retrySeq, setRetrySeq] = useState(0);

  const identityKey = federatedSessionSearchKey(result.profileId, result.session.id);
  const owners = profiles?.filter(profile => profile.id === result.profileId);
  const sourceProfile = owners?.length === 1 ? owners[0] : undefined;
  const expectedServerId = sourceProfile?.serverId;
  const liveSource = result.presence === "online"
    ? liveProjectSources?.find((source) => source.profile.id === result.profileId && (expectedServerId === undefined || source.profile.serverId === expectedServerId))
    : undefined;
  const liveSession = liveSource?.snapshot.sessions.find((candidate) => candidate.id === result.session.id && !candidate.hidden);
  const hydratedSession = hydrationState?.key === identityKey && hydrationState.status === "ready"
    ? hydrationState.session
    : undefined;
  const needsHydration = result.presence === "online" && liveSession === undefined && onReadRemoteSession !== undefined;
  const hydrationStatus: "ready" | "loading" | "failed" = !needsHydration || hydratedSession !== undefined
    ? "ready"
    : hydrationState?.key === identityKey
      ? hydrationState.status
      : "loading";

  useEffect(() => {
    if (!menuOpen || !needsHydration || hydratedSession !== undefined || onReadRemoteSession === undefined) return;
    const abort = new AbortController();
    setHydrationState({ key: identityKey, status: "loading" });
    void onReadRemoteSession(result.profileId, result.session.id, abort.signal).then((fetched) => {
      if (abort.signal.aborted) return;
      if (fetched === undefined || fetched.id !== result.session.id) {
        setHydrationState({ key: identityKey, status: "failed" });
        return;
      }
      setHydrationState({ key: identityKey, status: "ready", session: fetched });
      onPatchRemoteSession(result.profileId, result.session.id, {
        name: fetched.name,
        pinned: fetched.pinned,
        archived: fetched.archived,
        ...(fetched.taskTags === undefined ? {} : { taskTags: fetched.taskTags }),
        lastActivityAt: fetched.updatedAt
      });
    }).catch(() => {
      if (!abort.signal.aborted) setHydrationState({ key: identityKey, status: "failed" });
    });
    return () => abort.abort();
  }, [hydratedSession, identityKey, menuOpen, needsHydration, onPatchRemoteSession, onReadRemoteSession, result.profileId, result.session.id, retrySeq]);

  useLayoutEffect(() => {
    if (!editing) return;
    renameInputRef.current?.focus({ preventScroll: true });
    renameInputRef.current?.select();
  }, [editing]);

  const effectiveMenuSession: SessionView = useMemo(() => {
    const base = liveSession ?? hydratedSession ?? fallbackSessionFromRemoteCache(result.session);
    return {
      ...base,
      name: result.session.name,
      pinned: result.session.pinned,
      archived: result.session.archived
    };
  }, [hydratedSession, liveSession, result.session]);

  const beginRename = (): void => {
    if (editing || result.presence !== "online" || hydrationStatus !== "ready") return;
    renameCommittedRef.current = false;
    setEditValue(result.session.name);
    setEditing(true);
  };
  const cancelRename = (): void => {
    renameCommittedRef.current = true;
    setEditing(false);
    requestAnimationFrame(() => cardButtonRef.current?.focus({ preventScroll: true }));
  };
  const commitRename = (restoreFocus: boolean): void => {
    if (renameCommittedRef.current) return;
    renameCommittedRef.current = true;
    setEditing(false);
    if (restoreFocus) requestAnimationFrame(() => cardButtonRef.current?.focus({ preventScroll: true }));
    const nextName = editValue.trim();
    if (nextName === "" || nextName === result.session.name) return;
    if (result.presence !== "online" || onRenameRemoteSession === undefined) {
      onNotice(t("session.remoteActionsUnavailable"));
      return;
    }
    void onRenameRemoteSession(result.profileId, result.session.id, nextName).then(() => {
      setRenamedQuery(query);
      onPatchRemoteSession(result.profileId, result.session.id, { name: nextName });
    }).catch((error: unknown) => {
      onNotice(error instanceof Error && error.message !== "" ? error.message : t("session.remoteActionsUnavailable"));
    });
  };
  const commitRenameRef = useRef(commitRename);
  commitRenameRef.current = commitRename;
  useEffect(() => {
    if (!editing) return;
    const ownerDocument = renameContainerRef.current?.ownerDocument;
    if (ownerDocument === undefined) return;
    const commitOutside = (event: globalThis.PointerEvent): void => {
      if (renameContainerRef.current?.contains(event.target as Node)) return;
      commitRenameRef.current(false);
    };
    ownerDocument.addEventListener("pointerdown", commitOutside, true);
    return () => ownerDocument.removeEventListener("pointerdown", commitOutside, true);
  }, [editing]);

  if (sessionOption === undefined || sessionOption.kind !== "remoteSession") return null;

  const openContextMenu = (event: ReactMouseEvent<HTMLElement>): void => {
    if (editing) {
      event.stopPropagation();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    setContextMenuRequest({ x: event.clientX, y: event.clientY, sequence: ++contextSeqRef.current });
  };

  const presenceLabel = machinePresenceText(result.presence, t);
  const sourceLabel = t(result.source === "live" ? "machine.searchLive" : "machine.searchCached");
  const canDrag = !editing && !menuOpen && result.presence === "online";
  const writeDisabled = result.presence !== "online" || hydrationStatus !== "ready";
  const staleHighlightsCleared = renamedQuery === query;
  const titleRanges = staleHighlightsCleared
    ? []
    : (result.titleRanges ?? conversationSearchHighlightRanges(result.session.name, query));
  const targetRanges = result.session.targetName === undefined
    ? []
    : conversationSearchHighlightRanges(result.session.targetName, query, MAX_SEARCH_PATH_HIGHLIGHT_RANGES);
  const matchKind = result.titleMatched && result.hits.length > 0
    ? "both"
    : result.titleMatched
      ? "title"
      : "content";

  const statusHeader = result.presence === "online" && hydrationStatus === "loading"
    ? <>
        <div className="session-menu__status" role="status">{t("session.loadingTask")}</div>
        <div className="menu-separator" role="separator" />
      </>
    : result.presence === "online" && hydrationStatus === "failed"
      ? <>
          <button
            type="button"
            role="menuitem"
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              setRetrySeq((seq) => seq + 1);
            }}
          >{t("common.retry")}</button>
          <div className="menu-separator" role="separator" />
        </>
      : undefined;

  return <section
    className="conversation-search-result conversation-search-result--remote"
    aria-label={`${result.session.name} · ${result.machineName}`}
    role="group"
    onContextMenu={openContextMenu}
  >
    {editing ? <div
      ref={renameContainerRef}
      data-search-result-rename="true"
      className="conversation-search-result__session session-row__main--editing"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) commitRename(false);
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        cancelRename();
      }}
    >
      <Laptop aria-hidden="true" />
      <span className="session-row__rename-field">
        <input
          ref={renameInputRef}
          className="session-row__rename-input"
          aria-label={t("session.rename")}
          value={editValue}
          maxLength={120}
          onChange={(event) => setEditValue(event.target.value)}
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
              event.preventDefault();
              event.stopPropagation();
              commitRename(true);
              return;
            }
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              cancelRename();
            }
          }}
        />
      </span>
    </div> : <button
      ref={cardButtonRef}
      id={ownsActiveIds ? searchOptionId(optionOffset) : undefined}
      className={cx("conversation-search-result__session", optionOffset === activeOptionIndex && "is-keyboard-active")}
      type="button"
      role="option"
      draggable={canDrag}
      aria-selected={optionOffset === activeOptionIndex}
      onMouseDown={preventMiddleClickAutoscroll}
      onMouseMove={() => onActiveOptionChange(optionOffset)}
      onClick={(event) => {
        if (isSidebarNewWindowActivation(event)) {
          event.preventDefault();
          event.stopPropagation();
          onOpenNewWindow(result.profileId, result.session, result.presence);
          return;
        }
        onActivate(sessionOption);
      }}
      onAuxClick={(event) => {
        if (event.button !== 1) return;
        event.preventDefault();
        event.stopPropagation();
        onOpenNewWindow(result.profileId, result.session, result.presence);
      }}
      onDragStart={(event) => startSearchCardDrag({
        event,
        canDrag,
        isRemote: true,
        archived: result.session.archived,
        profile: sourceProfile,
        sessionId: result.session.id,
        sessionName: result.session.name,
        t,
        onDragSessionStart
      })}
      onDragEnd={(event) => finishSearchCardDrag(event, onDragSessionEnd)}
    >
      <Laptop aria-hidden="true" />
      <span className="conversation-search-result__copy">
        <span className="conversation-search-result__title-line">
          <span className="conversation-search-result__title"><HighlightedText value={result.session.name} ranges={titleRanges} /></span>
          <TaskTagDots tags={result.session.taskTags} t={t} />
          {result.session.pairedWorkerOrigin && <PairedWorkerOriginMark compact t={t} origin={
            liveSession?.pairedWorkerOrigin?.released ? liveSession.pairedWorkerOrigin : { released: true, deviceName: "", leadTitle: "" }
          } />}
          {sidebarTaskPinned(result.session) && <Pin className="conversation-search-result__pin" aria-label={t("session.pin")} />}
        </span>
        <span className="conversation-search-result__meta">
          {result.session.targetName !== undefined && <><HighlightedText value={result.session.targetName} ranges={targetRanges} /> · </>}
          {result.machineName}
          {result.session.lastActivityAt === undefined ? "" : ` · ${formatRelativeTime(result.session.lastActivityAt, locale)}`} · {sourceLabel} · {presenceLabel}
        </span>
      </span>
      <span className="conversation-search-result__kind">{t(matchKind === "both" ? "nav.searchMatchBoth" : matchKind === "title" ? "nav.searchMatchTitle" : "nav.searchMatchContent")}</span>
    </button>}
    {hitOptions.length > 0 && <div className="conversation-search-result__hits">
      {hitOptions.map((hitOption, localHitIndex) => {
        const hitIndex = optionOffset + 1 + localHitIndex;
        const hit = hitOption.match;
        return <button
          id={ownsActiveIds ? searchOptionId(hitIndex) : undefined}
          className={cx("conversation-search-result__hit", hitIndex === activeOptionIndex && "is-keyboard-active")}
          type="button"
          role="option"
          draggable={canDrag}
          aria-selected={hitIndex === activeOptionIndex}
          key={hit.eventId}
          title={hit.snippet}
          onMouseDown={(event) => {
            event.stopPropagation();
            preventMiddleClickAutoscroll(event);
          }}
          onMouseMove={() => onActiveOptionChange(hitIndex)}
          onContextMenu={openContextMenu}
          onClick={(event) => {
            event.stopPropagation();
            if (isSidebarNewWindowActivation(event)) {
              event.preventDefault();
              onOpenNewWindow(result.profileId, result.session, result.presence, {
                messageEventId: hit.eventId,
                messageId: hit.timelineItemId
              });
              return;
            }
            onActivate(hitOption);
          }}
          onAuxClick={(event) => {
            if (event.button !== 1) return;
            event.preventDefault();
            event.stopPropagation();
            onOpenNewWindow(result.profileId, result.session, result.presence, {
              messageEventId: hit.eventId,
              messageId: hit.timelineItemId
            });
          }}
          onDragStart={(event) => startSearchCardDrag({
            event,
            canDrag,
            isRemote: true,
            archived: result.session.archived,
            profile: sourceProfile,
            sessionId: result.session.id,
            sessionName: result.session.name,
            anchor: { messageEventId: hit.eventId, messageId: hit.timelineItemId },
            t,
            onDragSessionStart
          })}
          onDragEnd={(event) => finishSearchCardDrag(event, onDragSessionEnd)}
        >
          <strong><HighlightedText value={hit.snippet} ranges={conversationSearchHighlightRanges(hit.snippet, query)} /></strong>
          <small>{t(hit.role === "user" ? "nav.messageByYou" : "nav.messageByAgent")} · {formatRelativeTime(hit.createdAt, locale)}</small>
        </button>;
      })}
      {expandOption !== undefined && (() => {
        const expandIndex = optionOffset + 1 + hitOptions.length;
        return <button
          id={ownsActiveIds ? searchOptionId(expandIndex) : undefined}
          className={cx("conversation-search-result__more", expandIndex === activeOptionIndex && "is-keyboard-active")}
          type="button"
          role="option"
          aria-selected={expandIndex === activeOptionIndex}
          onMouseMove={() => onActiveOptionChange(expandIndex)}
          onClick={(event) => {
            event.stopPropagation();
            onActivate(expandOption);
          }}
        >{t("nav.searchMoreHits", { count: expandOption.hiddenHitCount })}</button>;
      })()}
    </div>}
    {!editing && <SessionActionsMenu
      session={effectiveMenuSession}
      t={t}
      triggerHidden
      remoteMode
      writeActionsDisabled={writeDisabled}
      statusHeader={statusHeader}
      restoreFocusRef={cardButtonRef}
      onOpenChange={setMenuOpen}
      onStartRename={beginRename}
      taskTags={[]}
      onToggleTaskTag={() => undefined}
      onManageTaskTags={() => undefined}
      onMarkUnread={onMarkRemoteUnread && !writeDisabled ? task => {
        void onMarkRemoteUnread(result.profileId, task).catch((error: unknown) =>
          onNotice(error instanceof Error && error.message !== "" ? error.message : t("session.remoteActionsUnavailable")));
      } : undefined}
      onPin={() => {
        if (writeDisabled || onPinRemoteSession === undefined) return;
        const nextPinned = !effectiveMenuSession.pinned;
        void onPinRemoteSession(result.profileId, result.session.id, nextPinned).then(() => {
          onPatchRemoteSession(result.profileId, result.session.id, { pinned: nextPinned });
        }).catch((error: unknown) => {
          onNotice(error instanceof Error && error.message !== "" ? error.message : t("session.remoteActionsUnavailable"));
        });
      }}
      onArchive={() => {
        if (writeDisabled || onArchiveRemoteSession === undefined) return;
        const nextArchived = !effectiveMenuSession.archived;
        void onArchiveRemoteSession(result.profileId, result.session.id, nextArchived).then(() => {
          onPatchRemoteSession(result.profileId, result.session.id, { archived: nextArchived });
        }).catch((error: unknown) => {
          onNotice(error instanceof Error && error.message !== "" ? error.message : t("session.remoteActionsUnavailable"));
        });
      }}
      onPrefetchRemoval={() => undefined}
      onDelete={() => {
        if (writeDisabled || onDeleteRemoteSession === undefined) return;
        void onDeleteRemoteSession(result.profileId, result.session.id).then(() => {
          onDeleteRemoteSessionConfirmed(result.profileId, result.session.id);
        }).catch((error: unknown) => {
          onNotice(error instanceof Error && error.message !== "" ? error.message : t("session.remoteActionsUnavailable"));
        });
      }}
      onCopyTaskLink={() => onCopyTaskLink(result.profileId, result.session.id)}
      onSplitSession={() => undefined}
      onOpenSessionWindow={() => onOpenNewWindow(result.profileId, result.session, result.presence)}
      projectMenuTargets={[]}
      moving={false}
      onMoveSessionProject={() => undefined}
      contextMenuRequest={contextMenuRequest}
      onContextMenuRequestHandled={() => setContextMenuRequest(undefined)}
    />}
  </section>;
}

function SearchResults({
  results,
  optionOffset,
  query,
  activeSessionId,
  activeOptionIndex,
  expandedSessionIds,
  keyPrefix,
  profile,
  locale,
  t,
  ownsActiveIds,
  callbacks,
  onOpenNewWindow,
  onActivate,
  onActiveOptionChange,
  onDragSessionStart,
  onDragSessionEnd
}: {
  readonly results: ReturnType<typeof projectConversationSearchResults>;
  readonly optionOffset: number;
  readonly query: string;
  readonly activeSessionId?: string;
  readonly activeOptionIndex: number;
  readonly expandedSessionIds: ReadonlySet<string>;
  readonly keyPrefix: string;
  readonly profile?: ConnectionProfile;
  readonly locale: string;
  readonly t: Translator;
  readonly ownsActiveIds: boolean;
  readonly callbacks: SessionSectionCallbacks;
  readonly onOpenNewWindow: (session: SessionView, anchor?: SessionWindowMessageAnchor) => void;
  readonly onActivate: (option: ConversationSearchOption) => void;
  readonly onActiveOptionChange: (index: number) => void;
  readonly onDragSessionStart?: () => void;
  readonly onDragSessionEnd?: (droppedInWindow: boolean) => void;
}): JSX.Element {
  let optionIndex = optionOffset;
  return (
    <>
      {results.map((result) => {
        const startOffset = optionIndex;
        const visibleHits = expandedSessionIds.has(federatedSessionSearchKey(keyPrefix, result.session.id)) ? result.hits : result.hits.slice(0, 3);
        const hiddenHitCount = result.hits.length - visibleHits.length;
        optionIndex += 1 + visibleHits.length + (hiddenHitCount > 0 ? 1 : 0);
        return <LocalSearchResultCard
          key={result.session.id}
          result={result}
          visibleHits={visibleHits}
          hiddenHitCount={hiddenHitCount}
          optionOffset={startOffset}
          query={query}
          activeSessionId={activeSessionId}
          activeOptionIndex={activeOptionIndex}
          profile={profile}
          locale={locale}
          t={t}
          ownsActiveIds={ownsActiveIds}
          callbacks={callbacks}
          onOpenNewWindow={onOpenNewWindow}
          onActivate={onActivate}
          onActiveOptionChange={onActiveOptionChange}
          onDragSessionStart={onDragSessionStart}
          onDragSessionEnd={onDragSessionEnd}
        />;
      })}
    </>
  );
}

function LocalSearchResultCard({
  result,
  visibleHits,
  hiddenHitCount,
  optionOffset,
  query,
  activeSessionId,
  activeOptionIndex,
  profile,
  locale,
  t,
  ownsActiveIds,
  callbacks,
  onOpenNewWindow,
  onActivate,
  onActiveOptionChange,
  onDragSessionStart,
  onDragSessionEnd
}: {
  readonly result: ConversationSearchResult;
  readonly visibleHits: readonly SessionMessageSearchMatchView[];
  readonly hiddenHitCount: number;
  readonly optionOffset: number;
  readonly query: string;
  readonly activeSessionId?: string;
  readonly activeOptionIndex: number;
  readonly profile?: ConnectionProfile;
  readonly locale: string;
  readonly t: Translator;
  readonly ownsActiveIds: boolean;
  readonly callbacks: SessionSectionCallbacks;
  readonly onOpenNewWindow: (session: SessionView, anchor?: SessionWindowMessageAnchor) => void;
  readonly onActivate: (option: ConversationSearchOption) => void;
  readonly onActiveOptionChange: (index: number) => void;
  readonly onDragSessionStart?: () => void;
  readonly onDragSessionEnd?: (droppedInWindow: boolean) => void;
}): JSX.Element {
  const { session } = result;
  const sessionOption: ConversationSearchOption = { key: `session:${session.id}`, kind: "session", result };
  const sessionIndex = optionOffset;
  const matchKind = result.titleMatch === null ? "content" : result.hits.length === 0 ? "title" : "both";

  const cardButtonRef = useRef<HTMLButtonElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const renameContainerRef = useRef<HTMLDivElement>(null);
  const renameCommittedRef = useRef(false);
  const contextSeqRef = useRef(0);
  const [contextMenuRequest, setContextMenuRequest] = useState<SessionMenuContextRequest>();
  const [menuOpen, setMenuOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editValue, setEditValue] = useState(session.name);
  const [renamedOverride, setRenamedOverride] = useState<{ readonly query: string; readonly name: string }>();

  const staleHighlightsCleared = renamedOverride?.query === query;
  const displayTitle = staleHighlightsCleared && session.name !== renamedOverride.name
    ? renamedOverride.name
    : session.name;

  useLayoutEffect(() => {
    if (!editing) return;
    renameInputRef.current?.focus({ preventScroll: true });
    renameInputRef.current?.select();
  }, [editing]);

  const beginRename = (): void => {
    if (editing) return;
    renameCommittedRef.current = false;
    setEditValue(displayTitle);
    setEditing(true);
  };
  const cancelRename = (): void => {
    renameCommittedRef.current = true;
    setEditing(false);
    requestAnimationFrame(() => cardButtonRef.current?.focus({ preventScroll: true }));
  };
  const commitRename = (restoreFocus: boolean): void => {
    if (renameCommittedRef.current) return;
    renameCommittedRef.current = true;
    setEditing(false);
    if (restoreFocus) requestAnimationFrame(() => cardButtonRef.current?.focus({ preventScroll: true }));
    const nextName = editValue.trim();
    if (nextName !== "" && nextName !== session.name) {
      setRenamedOverride({ query, name: nextName });
      callbacks.onRename(session, nextName);
    }
  };
  const commitRenameRef = useRef(commitRename);
  commitRenameRef.current = commitRename;
  useEffect(() => {
    if (!editing) return;
    const ownerDocument = renameContainerRef.current?.ownerDocument;
    if (ownerDocument === undefined) return;
    const commitOutside = (event: globalThis.PointerEvent): void => {
      if (renameContainerRef.current?.contains(event.target as Node)) return;
      commitRenameRef.current(false);
    };
    ownerDocument.addEventListener("pointerdown", commitOutside, true);
    return () => ownerDocument.removeEventListener("pointerdown", commitOutside, true);
  }, [editing]);

  const openContextMenu = (event: ReactMouseEvent<HTMLElement>): void => {
    if (editing) {
      event.stopPropagation();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    setContextMenuRequest({ x: event.clientX, y: event.clientY, sequence: ++contextSeqRef.current });
  };

  const titleRanges = staleHighlightsCleared ? [] : (result.titleMatch?.nameRanges ?? []);
  const targetRanges = result.target === undefined
    ? []
    : (result.titleMatch?.targetRanges !== undefined && result.titleMatch.targetRanges.length > 0
        ? result.titleMatch.targetRanges
        : conversationSearchHighlightRanges(result.target.name, query, MAX_SEARCH_PATH_HIGHLIGHT_RANGES));
  const canDrag = !editing && !menuOpen;

  return (
    <section
      className="conversation-search-result"
      aria-label={displayTitle}
      role="group"
      onContextMenu={openContextMenu}
    >
      {editing ? <div
        ref={renameContainerRef}
        data-search-result-rename="true"
        className="conversation-search-result__session session-row__main--editing"
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) commitRename(false);
        }}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          event.stopPropagation();
          cancelRename();
        }}
      >
        <MessageSquare aria-hidden="true" />
        <span className="session-row__rename-field">
          <input
            ref={renameInputRef}
            className="session-row__rename-input"
            aria-label={t("session.rename")}
            value={editValue}
            maxLength={120}
            onChange={(event) => setEditValue(event.target.value)}
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                event.stopPropagation();
                commitRename(true);
                return;
              }
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                cancelRename();
              }
            }}
          />
        </span>
      </div> : <button
        ref={cardButtonRef}
        id={ownsActiveIds ? searchOptionId(sessionIndex) : undefined}
        className={cx("conversation-search-result__session", session.id === activeSessionId && "is-current", sessionIndex === activeOptionIndex && "is-keyboard-active")}
        type="button"
        role="option"
        draggable={canDrag}
        aria-selected={sessionIndex === activeOptionIndex}
        onMouseDown={preventMiddleClickAutoscroll}
        onMouseMove={() => onActiveOptionChange(sessionIndex)}
        onClick={(event) => {
          if (isSidebarNewWindowActivation(event)) {
            event.preventDefault();
            event.stopPropagation();
            onOpenNewWindow(session);
            return;
          }
          onActivate(sessionOption);
        }}
        onAuxClick={(event) => {
          if (event.button !== 1) return;
          event.preventDefault();
          event.stopPropagation();
          onOpenNewWindow(session);
        }}
        onDragStart={(event) => startSearchCardDrag({
          event,
          canDrag,
          isRemote: false,
          archived: session.archived,
          profile,
          sessionId: session.id,
          sessionName: displayTitle,
          t,
          onDragSessionStart
        })}
        onDragEnd={(event) => finishSearchCardDrag(event, onDragSessionEnd)}
      >
        <MessageSquare aria-hidden="true" />
        <span className="conversation-search-result__copy">
          <span className="conversation-search-result__title-line">
            <span className="conversation-search-result__title"><HighlightedText value={displayTitle} ranges={titleRanges} /></span>
            <TaskTagDots tags={session.taskTags} t={t} />
            <PairedWorkerOriginMark compact t={t} origin={session.pairedWorkerOrigin} />
            {sidebarTaskPinned(session) && <Pin className="conversation-search-result__pin" aria-label={t("session.pin")} />}
          </span>
          <span className="conversation-search-result__meta">{result.target !== undefined && <><HighlightedText value={result.target.name} ranges={targetRanges} /> · </>}{formatRelativeTime(session.updatedAt, locale)}</span>
        </span>
        <span className="conversation-search-result__kind">{t(matchKind === "both" ? "nav.searchMatchBoth" : matchKind === "title" ? "nav.searchMatchTitle" : "nav.searchMatchContent")}</span>
      </button>}
      {result.hits.length > 0 && <div className="conversation-search-result__hits">{visibleHits.map((hit, localHitIndex) => {
        const hitIndex = optionOffset + 1 + localHitIndex;
        const option: ConversationSearchOption = { key: `message:${hit.sessionId}:${hit.eventId}`, kind: "message", result, hit };
        return (
          <button
            id={ownsActiveIds ? searchOptionId(hitIndex) : undefined}
            className={cx("conversation-search-result__hit", hitIndex === activeOptionIndex && "is-keyboard-active")}
            type="button"
            role="option"
            draggable={canDrag}
            aria-selected={hitIndex === activeOptionIndex}
            key={hit.eventId}
            title={hit.snippet}
            onMouseDown={(event) => {
              event.stopPropagation();
              preventMiddleClickAutoscroll(event);
            }}
            onMouseMove={() => onActiveOptionChange(hitIndex)}
            onContextMenu={openContextMenu}
            onClick={(event) => {
              event.stopPropagation();
              if (isSidebarNewWindowActivation(event)) {
                event.preventDefault();
                onOpenNewWindow(session, {
                  messageEventId: hit.eventId,
                  messageId: hit.timelineItemId
                });
                return;
              }
              onActivate(option);
            }}
            onAuxClick={(event) => {
              if (event.button !== 1) return;
              event.preventDefault();
              event.stopPropagation();
              onOpenNewWindow(session, {
                messageEventId: hit.eventId,
                messageId: hit.timelineItemId
              });
            }}
            onDragStart={(event) => startSearchCardDrag({
              event,
              canDrag,
              isRemote: false,
              archived: session.archived,
              profile,
              sessionId: session.id,
              sessionName: displayTitle,
              anchor: { messageEventId: hit.eventId, messageId: hit.timelineItemId },
              t,
              onDragSessionStart
            })}
            onDragEnd={(event) => finishSearchCardDrag(event, onDragSessionEnd)}
          >
            <strong><HighlightedText value={hit.snippet} ranges={conversationSearchHighlightRanges(hit.snippet, query)} /></strong>
            <small>{t(hit.role === "user" ? "nav.messageByYou" : "nav.messageByAgent")} · {formatRelativeTime(hit.createdAt, locale)}</small>
          </button>
        );
      })}{hiddenHitCount > 0 && (() => {
        const expandIndex = optionOffset + 1 + visibleHits.length;
        const option: ConversationSearchOption = { key: `expand:${session.id}`, kind: "expand", result };
        return <button
          id={ownsActiveIds ? searchOptionId(expandIndex) : undefined}
          className={cx("conversation-search-result__more", expandIndex === activeOptionIndex && "is-keyboard-active")}
          type="button"
          role="option"
          aria-selected={expandIndex === activeOptionIndex}
          onMouseMove={() => onActiveOptionChange(expandIndex)}
          onClick={(event) => {
            event.stopPropagation();
            onActivate(option);
          }}
        >{t("nav.searchMoreHits", { count: hiddenHitCount })}</button>;
      })()}</div>}
      {!editing && <SessionActionsMenu
        session={session}
        t={t}
        triggerHidden
        restoreFocusRef={cardButtonRef}
        onOpenChange={setMenuOpen}
        onStartRename={beginRename}
        taskTags={callbacks.taskTags}
        onToggleTaskTag={callbacks.onToggleTaskTag}
        onManageTaskTags={callbacks.onManageTaskTags}
        onPin={callbacks.onPin}
        onArchive={callbacks.onArchive}
        onMarkUnread={callbacks.onMarkUnread}
        onSnooze={callbacks.onSnooze}
        onPrefetchRemoval={callbacks.onPrefetchRemoval}
        onDelete={callbacks.onDelete}
        onCopyTaskLink={callbacks.onCopyTaskLink}
        onExportPortableSession={callbacks.canExportPortableSession(session) ? callbacks.onExportPortableSession : undefined}
        onSplitSession={callbacks.onSplitSession}
        onOpenSessionWindow={() => onOpenNewWindow(session)}
        projectMenuTargets={callbacks.projectMenuTargets}
        moving={callbacks.movingSessionProjectIds.has(session.id)}
        onMoveSessionProject={callbacks.onMoveSessionProject}
        onCopyToAnotherNode={callbacks.onCopyToAnotherNode}
        onOpenProjectSettings={callbacks.onOpenProjectSettings}
        contextMenuRequest={contextMenuRequest}
        onContextMenuRequestHandled={() => setContextMenuRequest(undefined)}
      />}
    </section>
  );
}

function searchOptionId(index: number): string {
  return `conversation-search-option-${index}`;
}

function sidebarSearchOptionKey(option: SidebarSearchOption, currentProfileId: string): string {
  if (option.kind === "partnerConversation") return option.key;
  if ("profileId" in option) {
    return JSON.stringify([option.profileId, option.kind, option.session.id, option.kind === "remoteMessage" ? option.match.eventId : null]);
  }
  return JSON.stringify([currentProfileId, option.kind, option.result.session.id, option.hit?.eventId ?? null]);
}

function sessionCallbacks(
  props: SidebarProps,
  beforeNavigate?: (session: SessionView, modifiers?: SessionSelectionModifiers) => boolean | void,
  selectedSessionIds: ReadonlySet<string> = EMPTY_SESSION_ID_SET
): SessionSectionCallbacks {
  return {
    onSelect: (session, modifiers) => {
      if (beforeNavigate?.(session, modifiers) === false) return;
      props.onNavigate({ kind: "session", sessionId: session.id });
      props.onClose();
    },
    onBrowseFiles: (session) => {
      beforeNavigate?.(session);
      const target = props.snapshot.targets.find((candidate) => candidate.id === session.targetId);
      const remembered = target === undefined ? undefined : workspaceSelectedFileStore.get(target.workspaceId);
      props.onNavigate({
        kind: "files",
        sessionId: session.id,
        ...(remembered === undefined ? {} : { file: remembered })
      });
      props.onClose();
    },
    onRename: props.onRename,
    onSuggestTitle: props.onSuggestTitle,
    canSuggestTitle: (session) => props.onSuggestTitle !== undefined && props.snapshot.backends
      .find((backend) => backend.id === session.backendId)?.capabilities.get("session.ai_rename")?.supported === true,
    titleSuggestionOwnerKey: JSON.stringify([
      props.titleSuggestionOwnerKey ?? props.sidebarOwnerId,
      props.machineControl?.activeProfile.id,
      props.snapshot.generation.toString(),
      props.activeSessionId
    ]),
    taskTags: props.snapshot.taskTags,
    onToggleTaskTag: props.onToggleTaskTag ?? (() => undefined),
    onManageTaskTags: props.onManageTaskTags ?? (() => undefined),
    onPin: props.onPin,
    onArchive: props.onArchive,
    onArchiveSchedule: props.onTaskBatch === undefined ? undefined : schedule => {
      if (!schedule.revision) return;
      const generated = sessionsForSidebarStatus(props.snapshot.sessions, "all", "list")
        .filter(session => session.automationOrigin?.scheduleId === schedule.id);
      props.onTaskBatch?.(selectTaskBatch(schedule.name, { case: "schedule",
        value: { scheduleId: schedule.id, scheduleRevision: { value: schedule.revision } } }, generated, true));
    },
    onMarkUnread: props.onMarkUnread,
    onSnooze: props.onSnooze,
    onPrefetchRemoval: props.onPrefetchRemoval ?? (() => undefined),
    onDelete: props.onDelete,
    onCopyTaskLink: props.onCopyTaskLink ?? (() => undefined),
    onExportPortableSession: props.onExportPortableSession,
    canExportPortableSession: (session) => props.onExportPortableSession !== undefined
      && portableSessionExportSupported(session, props.snapshot),
    onSplitSession: props.onSplitSession ?? (() => undefined),
    onOpenSessionWindow: props.onOpenSessionWindow ?? (() => undefined),
    canOpenSessionWindow: props.onOpenSessionWindow !== undefined,
    selectedSessionIds,
    projectMenuTargets: props.snapshot.targets.filter((target) => !target.archived && target.remoteWorkspace === undefined),
    movingSessionProjectIds: props.movingSessionProjectIds ?? EMPTY_SESSION_ID_SET,
    onMoveSessionProject: props.onMoveSessionProject ?? (() => undefined),
    onCopyToAnotherNode: props.onCopyToAnotherNode,
    onOpenProjectSettings: props.onOpenProjectSettings
  };
}

interface SessionSectionCallbacks {
  readonly onArchiveSchedule?: (schedule: ScheduleView) => void;
  readonly onSelect: (session: SessionView, modifiers?: SessionSelectionModifiers) => void;
  readonly onBrowseFiles: (session: SessionView) => void;
  readonly onRename: (session: SessionView, name: string) => void;
  readonly onSuggestTitle?: (session: SessionView, signal: AbortSignal) => Promise<SessionTitleSuggestionView>;
  readonly canSuggestTitle: (session: SessionView) => boolean;
  readonly titleSuggestionOwnerKey: string;
  readonly taskTags: AppSnapshot["taskTags"];
  readonly onToggleTaskTag: (session: SessionView, tagId: string, attached: boolean) => void;
  readonly onManageTaskTags: (session: SessionView) => void;
  readonly onPin: (session: SessionView) => void;
  readonly onArchive: (session: SessionView) => void;
  readonly onMarkUnread?: (session: SessionView) => void;
  readonly onSnooze?: (session: SessionView) => void;
  readonly onPrefetchRemoval: (session: SessionView) => void;
  readonly onDelete: (session: SessionView) => void;
  readonly onCopyTaskLink: (session: SessionView) => void;
  readonly onExportPortableSession?: (session: SessionView) => void;
  readonly canExportPortableSession: (session: SessionView) => boolean;
  readonly onSplitSession: (session: SessionView, side: "right" | "bottom") => void;
  readonly onOpenSessionWindow: (session: SessionView) => void;
  readonly canOpenSessionWindow?: boolean;
  readonly selectedSessionIds: ReadonlySet<string>;
  readonly projectMenuTargets: readonly TargetView[];
  readonly movingSessionProjectIds: ReadonlySet<string>;
  readonly onMoveSessionProject: (session: SessionView, placement: SessionProjectNavigationPlacement) => void;
  readonly onCopyToAnotherNode?: (session: SessionView) => void;
  readonly onOpenProjectSettings?: (projectId: string) => void;
}

interface SessionSelectionModifiers extends SidebarClickModifiers {
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
}

interface SessionPriorityProps {
  readonly priorityContext: SidebarPriorityContext;
}

interface SessionDisplayProps {
  readonly sessionInfoFields: readonly SidebarSessionInfoField[];
  readonly sessionProfile?: ConnectionProfile;
  readonly pairedDraftSessionIds?: ReadonlySet<string>;
  readonly projectNameFor: (session: SessionView) => string | undefined;
  readonly environmentNameFor: (session: SessionView) => string;
  readonly automationNameFor: (session: SessionView) => string | undefined;
}

interface SidebarListContextMenuRequest {
  readonly x: number;
  readonly y: number;
}

type SidebarListMenuAnchor =
  | { readonly kind: "trigger"; readonly right: number; readonly bottom: number }
  | { readonly kind: "point"; readonly x: number; readonly y: number };

type SidebarSettingsSubmenuKind = "filters" | "taskInfo";
type SidebarSettingsFilterMenuKind = "status" | "projects" | "source" | "creators" | "backend" | "lastActivity";

interface SidebarSettingsNestedMenu<TKind extends string> {
  readonly kind: TKind;
  readonly trigger: HTMLButtonElement;
  readonly x: number;
  readonly y: number;
}

function SidebarListSettings({ layout, targets, hiddenProjectIds, backends, sessions, pluginInstallations, creatorChoices, activeContentFilterCount, deviceGroupingAvailable, deviceStripAvailable, foldAction, contextMenuRequest, t, onContextMenuRequestHandled, onListModeChange, onStatusChange, onGroupByChange, onGroupDialogueChange, onGroupDeviceChange, onShowDeviceStripChange, onSortByChange, onProjectOrderChange, onMainViewModeChange, onProjectFilterToggle, onProjectFilterReset, onSourceChange, onHideEmptyProjectsChange, onHideScheduledTasksChange, onHideMessagingTasksChange, onHideTaskCreatedChange, onCreatorsChange, onBackendChange, onLastActivityChange, onResetContentFilters, onLocateCurrentTask, onToggleAllGroups, onSessionInfoFieldToggle }: {
  readonly layout: SidebarLayout;
  readonly targets: readonly TargetView[];
  readonly hiddenProjectIds: ReadonlySet<string>;
  readonly backends: readonly { readonly id: string; readonly name: string }[];
  readonly sessions: readonly SessionView[];
  readonly pluginInstallations: readonly { readonly source: SearchInstallation; readonly label: string }[];
  readonly activeContentFilterCount: number;
  readonly deviceGroupingAvailable: boolean;
  readonly deviceStripAvailable: boolean;
  readonly foldAction?: "collapseGroups" | "collapseDevices" | "expandAll";
  readonly contextMenuRequest?: SidebarListContextMenuRequest;
  readonly t: Translator;
  readonly onContextMenuRequestHandled: () => void;
  readonly onListModeChange: (mode: SidebarListMode) => void;
  readonly onStatusChange: (status: SidebarLayout["status"]) => void;
  readonly onGroupByChange: (groupBy: SidebarLayout["groupBy"]) => void;
  readonly onGroupDialogueChange: (groupDialogue: boolean) => void;
  readonly onGroupDeviceChange: (groupDevice: boolean) => void;
  readonly onShowDeviceStripChange: (visible: boolean) => void;
  readonly onSortByChange: (sortBy: SidebarLayout["sortBy"]) => void;
  readonly onProjectOrderChange: (projectOrder: SidebarLayout["projectOrder"]) => void;
  readonly onMainViewModeChange: (viewMode: SidebarLayout["mainViewMode"]) => void;
  readonly onProjectFilterToggle: (projectId: string) => void;
  readonly onProjectFilterReset: () => void;
  readonly onSourceChange: (taskSource: SidebarLayout["taskSource"]) => void;
  readonly onHideEmptyProjectsChange?: (hide: boolean) => void;
  readonly onHideScheduledTasksChange: (hide: boolean) => void;
  readonly onHideMessagingTasksChange: (hide: boolean) => void;
  readonly onHideTaskCreatedChange: (hide: boolean) => void;
  readonly onCreatorsChange: (value: TaskCreatorFilter | undefined) => void;
  readonly creatorChoices: readonly CreatorChoice[];
  readonly onBackendChange: (backendId: TaskBackendSelection) => void;
  readonly onLastActivityChange: (lastActivity: SidebarLayout["lastActivity"]) => void;
  readonly onResetContentFilters: () => void;
  readonly onLocateCurrentTask?: () => void;
  readonly onToggleAllGroups: () => void;
  readonly onSessionInfoFieldToggle: (field: SidebarSessionInfoField) => void;
}): JSX.Element {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const submenuRef = useRef<HTMLDivElement>(null);
  const filterMenuRef = useRef<HTMLDivElement>(null);
  const focusTargetRef = useRef<"first" | "last">("first");
  const menuId = useId();
  const [menu, setMenu] = useState<{ readonly anchor: SidebarListMenuAnchor; readonly x: number; readonly y: number }>();
  const [submenu, setSubmenu] = useState<SidebarSettingsNestedMenu<SidebarSettingsSubmenuKind>>();
  const [filterMenu, setFilterMenu] = useState<SidebarSettingsNestedMenu<SidebarSettingsFilterMenuKind>>();
  const positionFor = (anchor: SidebarListMenuAnchor, width: number, height: number): { readonly x: number; readonly y: number } | undefined => {
    const ownerWindow = triggerRef.current?.ownerDocument.defaultView;
    return ownerWindow === null || ownerWindow === undefined
      ? undefined
      : sidebarListMenuPosition(anchor, { width, height }, { width: ownerWindow.innerWidth, height: ownerWindow.innerHeight });
  };
  const positionNested = (trigger: HTMLButtonElement, width: number, height: number): { readonly x: number; readonly y: number } | undefined => {
    const ownerWindow = trigger.ownerDocument.defaultView;
    return ownerWindow === null
      ? undefined
      : sidebarSessionSubmenuPosition(trigger.getBoundingClientRect(), { width, height }, { width: ownerWindow.innerWidth, height: ownerWindow.innerHeight });
  };
  const open = (anchor: SidebarListMenuAnchor, focusTarget: "first" | "last" = "first"): void => {
    const ownerWindow = triggerRef.current?.ownerDocument.defaultView;
    if (ownerWindow === null || ownerWindow === undefined) return;
    focusTargetRef.current = focusTarget;
    const position = positionFor(
      anchor,
      Math.min(SIDEBAR_LIST_MENU_WIDTH, Math.max(0, ownerWindow.innerWidth - (SESSION_ACTION_MENU_VIEWPORT_MARGIN * 2))),
      SIDEBAR_LIST_MENU_ESTIMATED_HEIGHT
    );
    if (position !== undefined) setMenu({ anchor, ...position });
  };
  const close = (restoreFocus: boolean): void => {
    setMenu(undefined);
    setSubmenu(undefined);
    setFilterMenu(undefined);
    if (restoreFocus) triggerRef.current?.focus({ preventScroll: true });
  };
  const openSubmenu = (kind: SidebarSettingsSubmenuKind, trigger: HTMLButtonElement): void => {
    const position = positionNested(trigger, 220, kind === "filters" ? 262 : 196);
    if (position === undefined) return;
    setSubmenu({ kind, trigger, ...position });
    setFilterMenu(undefined);
  };
  const openFilterMenu = (kind: SidebarSettingsFilterMenuKind, trigger: HTMLButtonElement): void => {
    const height = kind === "projects" ? 310 : kind === "lastActivity" ? 174 : 112;
    const position = positionNested(trigger, 220, height);
    if (position !== undefined) setFilterMenu({ kind, trigger, ...position });
  };

  useEffect(() => {
    if (contextMenuRequest === undefined) return;
    open({ kind: "point", x: contextMenuRequest.x, y: contextMenuRequest.y });
    onContextMenuRequestHandled();
  }, [contextMenuRequest]);

  useLayoutEffect(() => {
    if (menu === undefined) return;
    const popup = menuRef.current;
    const ownerWindow = triggerRef.current?.ownerDocument.defaultView;
    if (popup === null || ownerWindow === null || ownerWindow === undefined) return;
    const bounds = popup.getBoundingClientRect();
    const clamped = positionFor(menu.anchor, bounds.width, bounds.height);
    if (clamped !== undefined && (clamped.x !== menu.x || clamped.y !== menu.y)) setMenu({ anchor: menu.anchor, ...clamped });
    const frame = ownerWindow.requestAnimationFrame(() => {
      const items = popup.querySelectorAll<HTMLButtonElement>("[role^='menuitem']");
      (focusTargetRef.current === "last" ? items.item(items.length - 1) : items.item(0))?.focus({ preventScroll: true });
    });
    return () => ownerWindow.cancelAnimationFrame(frame);
  }, [menu]);

  useLayoutEffect(() => {
    const popup = filterMenu === undefined ? submenuRef.current : filterMenuRef.current;
    const ownerWindow = popup?.ownerDocument.defaultView;
    if (popup === null || popup === undefined || ownerWindow === null || ownerWindow === undefined) return;
    const frame = ownerWindow.requestAnimationFrame(() => popup.querySelector<HTMLButtonElement>("[role^='menuitem']:not([disabled])")?.focus({ preventScroll: true }));
    return () => ownerWindow.cancelAnimationFrame(frame);
  }, [filterMenu, submenu]);

  useEffect(() => {
    if (menu === undefined) return;
    const trigger = triggerRef.current;
    const ownerDocument = trigger?.ownerDocument;
    const ownerWindow = ownerDocument?.defaultView;
    if (trigger === null || trigger === undefined || ownerDocument === undefined || ownerWindow === null || ownerWindow === undefined) return;
    const closeOutside = (event: globalThis.PointerEvent): void => {
      const target = event.target;
      if (target instanceof Node && (trigger.contains(target)
        || menuRef.current?.contains(target) === true
        || submenuRef.current?.contains(target) === true
        || filterMenuRef.current?.contains(target) === true)) return;
      close(false);
    };
    const closeForViewportChange = (event: Event): void => {
      const target = event.target;
      if (target instanceof Node && (menuRef.current?.contains(target) === true
        || submenuRef.current?.contains(target) === true
        || filterMenuRef.current?.contains(target) === true)) return;
      close(false);
    };
    ownerDocument.addEventListener("pointerdown", closeOutside, true);
    ownerDocument.addEventListener("scroll", closeForViewportChange, true);
    ownerWindow.addEventListener("resize", closeForViewportChange);
    return () => {
      ownerDocument.removeEventListener("pointerdown", closeOutside, true);
      ownerDocument.removeEventListener("scroll", closeForViewportChange, true);
      ownerWindow.removeEventListener("resize", closeForViewportChange);
    };
  }, [menu]);

  const selectAndClose = (action: () => void): void => {
    action();
    close(false);
  };
  const navigateMenu = (event: KeyboardEvent<HTMLDivElement>): boolean => {
    const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("[role^='menuitem']:not([disabled])")];
    const activeIndex = items.indexOf(event.currentTarget.ownerDocument.activeElement as HTMLButtonElement);
    const nextIndex = event.key === "ArrowDown"
      ? (activeIndex + 1 + items.length) % items.length
      : event.key === "ArrowUp"
        ? (activeIndex - 1 + items.length) % items.length
        : event.key === "Home"
          ? 0
          : event.key === "End"
            ? items.length - 1
            : undefined;
    if (nextIndex === undefined || items.length === 0) return false;
    event.preventDefault();
    items[nextIndex]?.focus({ preventScroll: true });
    return true;
  };
  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === "Escape" || event.key === "Tab") {
      event.preventDefault();
      if (event.key === "Escape") event.stopPropagation();
      close(true);
      return;
    }
    navigateMenu(event);
  };
  const onSubmenuKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === "Tab") {
      close(false);
      return;
    }
    if (event.key === "Escape" || event.key === "ArrowLeft") {
      event.preventDefault();
      event.stopPropagation();
      const restore = filterMenu?.trigger ?? submenu?.trigger;
      if (filterMenu !== undefined) setFilterMenu(undefined);
      else setSubmenu(undefined);
      restore?.focus({ preventScroll: true });
      return;
    }
    navigateMenu(event);
  };
  const ownerDocument = triggerRef.current?.ownerDocument;
  const filterSummary = activeContentFilterCount === 0
    ? t("nav.filtersNone")
    : t("nav.filtersActive", { count: activeContentFilterCount });
  const statusSummary = t(layout.status === "active"
    ? "nav.searchStatusActive"
    : layout.status === "archived"
      ? "nav.searchStatusArchived"
      : "nav.searchStatusAll");
  const projectSummary = layout.projectFilter === "all"
    ? t("nav.searchProjectsAll")
    : t("nav.searchProjectsSelected", { count: layout.projectFilter.length });
  const sourceLabels = { all: t("nav.searchSourceAll"), ordinary: t("nav.searchSourceOrdinary"), plugins: t("nav.searchSourcePlugins") };
  const selectedCreators = layout.creators === "none" ? [] : layout.creators ?? [];
  const selectedCreatorKeys = new Set(selectedCreators.map(taskCreatorKey));
  const availableCreators = new Map(creatorChoices.map(choice => [taskCreatorKey(choice.creator), choice]));
  for (const creator of selectedCreators) {
    const key = taskCreatorKey(creator);
    if (!availableCreators.has(key)) availableCreators.set(key, { creator,
      label: t("nav.taskCreatorUnavailable", { id: creator.partnerId.slice(0, 8) }) });
  }
  const creatorsSummary = layout.creators === "none" ? t("nav.noTaskCreators") : layout.creators === undefined
    ? t("nav.allTaskCreators") : t("nav.taskCreatorsSelected", { count: selectedCreators.length });
  const selectedSource = layout.taskSource ?? "all";
  const selectedPlugins = typeof selectedSource === "string" ? [] : selectedSource;
  const selectedPluginKeys = new Set(selectedPlugins.map(pluginInstanceKey));
  const pluginChoices = new Map(pluginInstallations.map(({ source, label }) => {
    const instance = sidebarPluginInstance(source);
    return [pluginInstanceKey(instance), { instance, label }] as const;
  }));
  for (const instance of selectedPlugins) {
    const key = pluginInstanceKey(instance);
    if (!pluginChoices.has(key)) pluginChoices.set(key, { instance, label: `${t("nav.searchSourceUnavailable")} · ${instance.installationId.slice(0, 8)}` });
  }
  const sourceSummary = typeof selectedSource === "string" ? sourceLabels[selectedSource] : t("nav.searchSourcesSelected", { count: selectedSource.length });
  const selectedBackends = taskBackendIds(layout.backendId);
  const backendSummary = !selectedBackends.length ? t("nav.searchAgentAll")
    : selectedBackends.length === 1 ? backends.find(backend => backend.id === selectedBackends[0])?.name ?? selectedBackends[0]
      : t("nav.selectedAgents", { count: selectedBackends.length });
  const lastActivitySummary = t(layout.lastActivity === "1d"
    ? "nav.searchLastActivity1d"
    : layout.lastActivity === "3d"
      ? "nav.searchLastActivity3d"
      : layout.lastActivity === "7d"
        ? "nav.searchLastActivity7d"
        : layout.lastActivity === "30d"
          ? "nav.searchLastActivity30d"
          : "nav.searchLastActivityAll");
  const taskInfoSummary = layout.sessionInfoFields.length === 0
    ? t("nav.filtersNone")
    : layout.sessionInfoFields.map((field) => t(SIDEBAR_SESSION_INFO_OPTIONS.find((option) => option.value === field)?.label ?? "nav.sessionInfo")).join(" · ");
  const groupingSummary = [
    layout.groupBy === "project" ? t("nav.groupByProject") : undefined,
    deviceGroupingAvailable && layout.groupDevice ? t("nav.groupByDevice") : undefined,
    layout.groupDialogue ? t("nav.groupDialogue") : undefined
  ].filter((value): value is string => value !== undefined).join(", ") || t("nav.groupNone");
  const organizerAria = t("nav.organizeSidebarAria", {
    grouping: groupingSummary,
    sort: t(layout.sortBy === "priority"
      ? "nav.sortPriority"
      : layout.sortBy === "created"
        ? "nav.sortCreated"
        : "nav.sortRecent"),
    filters: filterSummary,
    display: t(layout.mainViewMode === "text" ? "nav.viewText" : "nav.viewList"),
    info: taskInfoSummary
  });
  const inboxMode = layout.listMode === "inbox";
  return <div className="sidebar-list-scope">
    <span>{t(inboxMode ? "inbox.title" : layout.status === "archived" ? "nav.archived" : layout.status === "all" ? "nav.searchScopeAll" : "nav.searchStatusActive")}{activeContentFilterCount > 0 && <small> · {t("nav.filtersActive", { count: activeContentFilterCount })}</small>}</span>
    <div className="sidebar-list-settings">
      {onLocateCurrentTask && <IconButton label={t("nav.locateCurrentTask")} onClick={onLocateCurrentTask}>
        <LocateFixed aria-hidden="true" />
      </IconButton>}
      {foldAction !== undefined && <IconButton
        className="sidebar-list-settings__fold"
        label={t(foldAction === "expandAll" ? "nav.expandAllGroups" : foldAction === "collapseDevices" ? "nav.collapseAllDevices" : "nav.collapseAllGroups")}
        onClick={onToggleAllGroups}
      >{foldAction === "expandAll" ? <ChevronsUpDown aria-hidden="true" /> : <ChevronsDownUp aria-hidden="true" />}</IconButton>}
      <IconButton
        buttonRef={triggerRef}
        label={organizerAria}
        tip={t("nav.organizeSidebar")}
        aria-pressed={activeContentFilterCount > 0}
        aria-haspopup="menu"
        aria-expanded={menu !== undefined}
        aria-controls={menu === undefined ? undefined : menuId}
        onClick={() => {
          if (menu !== undefined) close(false);
          else {
            const bounds = triggerRef.current?.getBoundingClientRect();
            if (bounds !== undefined) open({ kind: "trigger", right: bounds.right, bottom: bounds.bottom });
          }
        }}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          event.preventDefault();
          const bounds = event.currentTarget.getBoundingClientRect();
          open({ kind: "trigger", right: bounds.right, bottom: bounds.bottom }, event.key === "ArrowUp" ? "last" : "first");
        }}
      ><SlidersHorizontal aria-hidden="true" /></IconButton>
      {menu !== undefined && ownerDocument !== undefined && createPortal(<div
        ref={menuRef}
        id={menuId}
        className="sidebar-list-settings__menu"
        role="menu"
        aria-label={t("nav.organizeSidebar")}
        style={{ left: menu.x, top: menu.y }}
        onKeyDown={onMenuKeyDown}
      >
        {!inboxMode && <>
        <strong>{t("nav.grouping")}</strong>
        <button type="button" role="menuitemcheckbox" aria-checked={layout.groupBy === "project"} onClick={() => onGroupByChange(layout.groupBy === "project" ? "flat" : "project")}>
          <span>{t("nav.groupByProject")}</span>{layout.groupBy === "project" && <Check aria-hidden="true" />}
        </button>
        {deviceGroupingAvailable && <button type="button" role="menuitemcheckbox" aria-checked={layout.groupDevice} onClick={() => onGroupDeviceChange(!layout.groupDevice)}>
          <span>{t("nav.groupByDevice")}</span>{layout.groupDevice && <Check aria-hidden="true" />}
        </button>}
        <button type="button" role="menuitemcheckbox" aria-checked={layout.groupDialogue} onClick={() => onGroupDialogueChange(!layout.groupDialogue)}>
          <span>{t("nav.groupDialogue")}</span>{layout.groupDialogue && <Check aria-hidden="true" />}
        </button>
        <hr />
        <strong>{t("nav.taskSort")}</strong>
        <button type="button" role="menuitemradio" aria-checked={layout.sortBy === "recency"} onClick={() => selectAndClose(() => onSortByChange("recency"))}>
          <span>{t("nav.sortRecent")}</span>{layout.sortBy === "recency" && <Check aria-hidden="true" />}
        </button>
        <button type="button" role="menuitemradio" aria-checked={layout.sortBy === "created"} onClick={() => selectAndClose(() => onSortByChange("created"))}>
          <span>{t("nav.sortCreated")}</span>{layout.sortBy === "created" && <Check aria-hidden="true" />}
        </button>
        <button type="button" role="menuitemradio" aria-checked={layout.sortBy === "priority"} title={t("nav.sortPriorityHint")} onClick={() => selectAndClose(() => onSortByChange("priority"))}>
          <span>{t("nav.sortPriority")}</span>{layout.sortBy === "priority" && <Check aria-hidden="true" />}
        </button>
        {layout.groupBy === "project" && <>
          <hr />
          <strong>{t("nav.projectOrder")}</strong>
          <button type="button" role="menuitemradio" aria-checked={layout.projectOrder === "activity"} onClick={() => selectAndClose(() => onProjectOrderChange("activity"))}>
            <span>{t("nav.projectOrderActivity")}</span>{layout.projectOrder === "activity" && <Check aria-hidden="true" />}
          </button>
          <button type="button" role="menuitemradio" aria-checked={layout.projectOrder === "custom"} title={t("nav.projectOrderCustomHint")} onClick={() => selectAndClose(() => onProjectOrderChange("custom"))}>
            <span>{t("nav.projectOrderCustom")}</span>{layout.projectOrder === "custom" && <Check aria-hidden="true" />}
          </button>
        </>}
        <hr />
        </>}
        <button type="button" role="menuitem" aria-haspopup="menu" aria-expanded={submenu?.kind === "filters"} onClick={(event) => openSubmenu("filters", event.currentTarget)} onKeyDown={(event) => {
          if (event.key !== "ArrowRight") return;
          event.preventDefault();
          openSubmenu("filters", event.currentTarget);
        }}>
          <Filter className="sidebar-list-settings__option-icon" aria-hidden="true" />
          <span>{t("nav.filters")}</span>
          <small className={activeContentFilterCount > 0 ? "is-active" : undefined}>{filterSummary}</small>
          <ChevronRight aria-hidden="true" />
        </button>
        <hr />
        <strong>{t("nav.mainDisplay")}</strong>
        {(["tasks", "inbox"] as const).map(mode => {
          const Icon = mode === "tasks" ? LayoutList : Inbox;
          return <button type="button" role="menuitemradio" aria-checked={layout.listMode === mode} key={mode}
            onClick={() => selectAndClose(() => onListModeChange(mode))}>
            <Icon className="sidebar-list-settings__option-icon" aria-hidden="true" /><span>{t(mode === "tasks" ? "nav.taskListModeTasks" : "inbox.title")}</span>
            {layout.listMode === mode && <Check aria-hidden="true" />}
          </button>;
        })}
        <hr />
        {SIDEBAR_MAIN_VIEW_OPTIONS.map(({ value, label, Icon }) => <button type="button" role="menuitemradio" aria-checked={layout.mainViewMode === value} key={value} onClick={() => selectAndClose(() => onMainViewModeChange(value))}>
          <Icon className="sidebar-list-settings__option-icon" aria-hidden="true" /><span>{t(label)}</span>{layout.mainViewMode === value && <Check aria-hidden="true" />}
        </button>)}
        {deviceStripAvailable && <button type="button" role="menuitemcheckbox" aria-checked={layout.showDeviceStrip} onClick={() => onShowDeviceStripChange(!layout.showDeviceStrip)}>
          <Laptop className="sidebar-list-settings__option-icon" aria-hidden="true" /><span>{t("nav.deviceStrip")}</span>{layout.showDeviceStrip && <Check aria-hidden="true" />}
        </button>}
        <button type="button" role="menuitem" aria-haspopup="menu" aria-expanded={submenu?.kind === "taskInfo"} onClick={(event) => openSubmenu("taskInfo", event.currentTarget)} onKeyDown={(event) => {
          if (event.key !== "ArrowRight") return;
          event.preventDefault();
          openSubmenu("taskInfo", event.currentTarget);
        }}>
          <Info className="sidebar-list-settings__option-icon" aria-hidden="true" />
          <span>{t("nav.sessionInfo")}</span>
          <small aria-label={taskInfoSummary} className={layout.sessionInfoFields.length === 1 && layout.sessionInfoFields[0] === "time" ? undefined : "is-active"}>
            {layout.sessionInfoFields.length === 0 ? t("nav.filtersNone") : layout.sessionInfoFields.map((field) => {
              const Icon = SIDEBAR_SESSION_INFO_OPTIONS.find((option) => option.value === field)?.Icon;
              return Icon === undefined ? null : <Icon key={field} aria-hidden="true" />;
            })}
          </small>
          <ChevronRight aria-hidden="true" />
        </button>
      </div>, ownerDocument.body)}
      {submenu !== undefined && ownerDocument !== undefined && createPortal(<div
        ref={submenuRef}
        className="sidebar-list-settings__menu sidebar-list-settings__submenu"
        role="menu"
        aria-label={t(submenu.kind === "filters" ? "nav.filters" : "nav.sessionInfo")}
        style={{ left: submenu.x, top: submenu.y }}
        onKeyDown={onSubmenuKeyDown}
      >
        {submenu.kind === "filters" ? <>
          {!inboxMode && <button type="button" role="menuitem" aria-haspopup="menu" aria-expanded={filterMenu?.kind === "status"} onClick={(event) => openFilterMenu("status", event.currentTarget)} onKeyDown={(event) => {
            if (event.key !== "ArrowRight") return;
            event.preventDefault();
            openFilterMenu("status", event.currentTarget);
          }}>
            <CircleDot className="sidebar-list-settings__option-icon" aria-hidden="true" /><span>{t("nav.searchStatus")}</span><small>{statusSummary}</small><ChevronRight aria-hidden="true" />
          </button>}
          <button type="button" role="menuitem" aria-haspopup="menu" aria-expanded={filterMenu?.kind === "projects"} onClick={(event) => openFilterMenu("projects", event.currentTarget)} onKeyDown={(event) => {
            if (event.key !== "ArrowRight") return;
            event.preventDefault();
            openFilterMenu("projects", event.currentTarget);
          }}>
            <FolderOpen className="sidebar-list-settings__option-icon" aria-hidden="true" /><span>{t("nav.searchProjects")}</span><small>{projectSummary}</small><ChevronRight aria-hidden="true" />
          </button>
          <button type="button" role="menuitem" aria-haspopup="menu" aria-expanded={filterMenu?.kind === "source"} onClick={(event) => openFilterMenu("source", event.currentTarget)} onKeyDown={(event) => {
            if (event.key !== "ArrowRight") return;
            event.preventDefault();
            openFilterMenu("source", event.currentTarget);
          }}>
            <Boxes className="sidebar-list-settings__option-icon" aria-hidden="true" /><span>{t("nav.searchSource")}</span><small>{sourceSummary}</small><ChevronRight aria-hidden="true" />
          </button>
          <button type="button" role="menuitem" aria-haspopup="menu" aria-expanded={filterMenu?.kind === "creators"}
            onClick={(event) => openFilterMenu("creators", event.currentTarget)} onKeyDown={(event) => {
              if (event.key !== "ArrowRight") return;
              event.preventDefault();
              openFilterMenu("creators", event.currentTarget);
            }}>
            <Bot className="sidebar-list-settings__option-icon" aria-hidden="true" /><span>{t("nav.taskCreators")}</span><small>{creatorsSummary}</small><ChevronRight aria-hidden="true" />
          </button>
          <button type="button" role="menuitem" aria-haspopup="menu" aria-expanded={filterMenu?.kind === "backend"} onClick={(event) => openFilterMenu("backend", event.currentTarget)} onKeyDown={(event) => {
            if (event.key !== "ArrowRight") return;
            event.preventDefault();
            openFilterMenu("backend", event.currentTarget);
          }}>
            <Bot className="sidebar-list-settings__option-icon" aria-hidden="true" /><span>{t("nav.searchAgent")}</span><small>{backendSummary}</small><ChevronRight aria-hidden="true" />
          </button>
          <button type="button" role="menuitem" aria-haspopup="menu" aria-expanded={filterMenu?.kind === "lastActivity"} onClick={(event) => openFilterMenu("lastActivity", event.currentTarget)} onKeyDown={(event) => {
            if (event.key !== "ArrowRight") return;
            event.preventDefault();
            openFilterMenu("lastActivity", event.currentTarget);
          }}>
            <CalendarClock className="sidebar-list-settings__option-icon" aria-hidden="true" /><span>{t("nav.searchLastActivity")}</span><small>{lastActivitySummary}</small><ChevronRight aria-hidden="true" />
          </button>
          {onHideEmptyProjectsChange && <button type="button" role="menuitemcheckbox" aria-checked={layout.hideEmptyProjects === true} onClick={() => onHideEmptyProjectsChange(!layout.hideEmptyProjects)}>
            <FolderOpen className="sidebar-list-settings__option-icon" aria-hidden="true" /><span>{t("nav.hideEmptyProjects")}</span>{layout.hideEmptyProjects && <Check aria-hidden="true" />}
          </button>}
          <button type="button" role="menuitemcheckbox" aria-checked={layout.hideScheduledTasks === true} onClick={() => onHideScheduledTasksChange(!layout.hideScheduledTasks)}>
            <Clock className="sidebar-list-settings__option-icon" aria-hidden="true" /><span>{t("nav.hideScheduledTasks")}</span>{layout.hideScheduledTasks && <Check aria-hidden="true" />}
          </button>
          <button type="button" role="menuitemcheckbox" aria-checked={layout.hideMessagingTasks === true} onClick={() => onHideMessagingTasksChange(!layout.hideMessagingTasks)}>
            <MessageSquare className="sidebar-list-settings__option-icon" aria-hidden="true" /><span>{t("nav.hideMessagingTasks")}</span>{layout.hideMessagingTasks && <Check aria-hidden="true" />}
          </button>
          <button type="button" role="menuitemcheckbox" aria-checked={layout.hideTaskCreated === true} onClick={() => onHideTaskCreatedChange(!layout.hideTaskCreated)}>
            <GitBranch className="sidebar-list-settings__option-icon" aria-hidden="true" /><span>{t("nav.hideTaskCreated")}</span>{layout.hideTaskCreated && <Check aria-hidden="true" />}
          </button>
          <hr />
          <button type="button" role="menuitem" disabled={activeContentFilterCount === 0} onClick={onResetContentFilters}><span>{t("nav.searchFilterReset")}</span></button>
        </> : <>
          {SIDEBAR_SESSION_INFO_OPTIONS.map(({ value, label, Icon }) => <button type="button" role="menuitemcheckbox" aria-checked={layout.sessionInfoFields.includes(value)} key={value} onClick={() => onSessionInfoFieldToggle(value)}>
            <Icon className="sidebar-list-settings__option-icon" aria-hidden="true" /><span>{t(label)}</span>{layout.sessionInfoFields.includes(value) && <Check aria-hidden="true" />}
          </button>)}
          <small className="sidebar-list-settings__hint">{t("nav.sessionInfoOrderHint")}</small>
        </>}
      </div>, ownerDocument.body)}
      {filterMenu !== undefined && ownerDocument !== undefined && createPortal(<div
        ref={filterMenuRef}
        className={cx("sidebar-list-settings__menu", "sidebar-list-settings__submenu", filterMenu.kind === "projects" && "sidebar-list-settings__submenu--projects")}
        role="menu"
        aria-label={t(filterMenu.kind === "status"
          ? "nav.searchStatus"
          : filterMenu.kind === "projects"
            ? "nav.searchProjects"
            : filterMenu.kind === "backend"
              ? "nav.searchAgent"
              : filterMenu.kind === "creators" ? "nav.taskCreators"
              : filterMenu.kind === "source" ? "nav.searchSource" : "nav.searchLastActivity")}
        style={{ left: filterMenu.x, top: filterMenu.y }}
        onKeyDown={onSubmenuKeyDown}
      >
        {filterMenu.kind === "status" && (["active", "archived", "all"] as const).map((status) => <button type="button" role="menuitemradio" aria-checked={layout.status === status} key={status} onClick={() => onStatusChange(status)}>
          <span>{t(status === "active" ? "nav.searchStatusActive" : status === "archived" ? "nav.searchStatusArchived" : "nav.searchStatusAll")}</span>{layout.status === status && <Check aria-hidden="true" />}
        </button>)}
        {filterMenu.kind === "projects" && <>
          <button type="button" role="menuitemcheckbox" aria-checked={layout.projectFilter === "all"} onClick={onProjectFilterReset}><span>{t("nav.searchProjectsAll")}</span>{layout.projectFilter === "all" && <Check aria-hidden="true" />}</button>
          <hr />
          <button type="button" role="menuitemcheckbox" aria-checked={layout.projectFilter === "all" || layout.projectFilter.includes(SIDEBAR_DIALOGUE_FILTER_ID)} onClick={() => onProjectFilterToggle(SIDEBAR_DIALOGUE_FILTER_ID)}>
            <span>{t("nav.dialogue")}</span><small>{sessions.filter((session) => sidebarNavigationProjectId(session, hiddenProjectIds) === undefined).length}</small>{(layout.projectFilter === "all" || layout.projectFilter.includes(SIDEBAR_DIALOGUE_FILTER_ID)) && <Check aria-hidden="true" />}
          </button>
          {targets.map((target) => <button type="button" role="menuitemcheckbox" aria-checked={layout.projectFilter === "all" || layout.projectFilter.includes(target.id)} key={target.id} onClick={() => onProjectFilterToggle(target.id)}>
            <span>{target.name}</span><small>{sessions.filter((session) => session.projectId === target.id).length}</small>{(layout.projectFilter === "all" || layout.projectFilter.includes(target.id)) && <Check aria-hidden="true" />}
          </button>)}
        </>}
        {filterMenu.kind === "creators" && <>
          <button type="button" role="menuitemradio" aria-checked={layout.creators === undefined} onClick={() => onCreatorsChange(undefined)}>
            <span>{t("nav.allTaskCreators")}</span>{layout.creators === undefined && <Check aria-hidden="true" />}
          </button>
          <button type="button" role="menuitemradio" aria-checked={layout.creators === "none"} onClick={() => onCreatorsChange("none")}>
            <span>{t("nav.noTaskCreators")}</span>{layout.creators === "none" && <Check aria-hidden="true" />}
          </button>
          {availableCreators.size > 0 && <hr />}
          {[...availableCreators].map(([key, { creator, label }]) => <button key={key} type="button" role="menuitemcheckbox"
            aria-checked={selectedCreatorKeys.has(key)} onClick={() => onCreatorsChange(toggleTaskCreator(layout.creators, creator))}>
            <span>{label}</span>{selectedCreatorKeys.has(key) && <Check aria-hidden="true" />}
          </button>)}
        </>}
        {filterMenu.kind === "source" && <>
          {(["all", "ordinary", "plugins"] as const).map((source) => <button type="button" role="menuitemradio" aria-checked={selectedSource === source} key={source} onClick={() => onSourceChange(source === "all" ? undefined : source)}>
            <span>{sourceLabels[source]}</span>{selectedSource === source && <Check aria-hidden="true" />}
          </button>)}
          {pluginChoices.size > 0 && <hr />}
          {[...pluginChoices].map(([key, { instance, label }]) => {
            const checked = selectedPluginKeys.has(key);
            return <button type="button" role="menuitemcheckbox" aria-checked={checked} key={key}
              onClick={() => onSourceChange(toggleTaskPlugin(layout.taskSource, instance))}><span>{label}</span>{checked && <Check aria-hidden="true" />}</button>;
          })}
        </>}
        {filterMenu.kind === "backend" && <>
          <button type="button" role="menuitemcheckbox" aria-checked={!selectedBackends.length} onClick={() => onBackendChange("all")}>
            <span>{t("nav.searchAgentAll")}</span>{!selectedBackends.length && <Check aria-hidden="true" />}
          </button>
          {backends.map(backend => {
            const checked = !selectedBackends.length || selectedBackends.includes(backend.id);
            return <button type="button" role="menuitemcheckbox" aria-checked={checked} key={backend.id}
              onClick={() => onBackendChange(toggleTaskBackend(layout.backendId, backend.id) ?? "all")}>
              <span>{backend.name}</span>{checked && <Check aria-hidden="true" />}
            </button>;
          })}
        </>}
        {filterMenu.kind === "lastActivity" && (["1d", "3d", "7d", "30d", "all"] as const).map((lastActivity) => <button type="button" role="menuitemradio" aria-checked={layout.lastActivity === lastActivity} key={lastActivity} onClick={() => onLastActivityChange(lastActivity)}>
          <span>{t(lastActivity === "1d" ? "nav.searchLastActivity1d" : lastActivity === "3d" ? "nav.searchLastActivity3d" : lastActivity === "7d" ? "nav.searchLastActivity7d" : lastActivity === "30d" ? "nav.searchLastActivity30d" : "nav.searchLastActivityAll")}</span>{layout.lastActivity === lastActivity && <Check aria-hidden="true" />}
        </button>)}
      </div>, ownerDocument.body)}
    </div>
  </div>;
}

function PinnedSessionSection({
  collapsed,
  onToggle,
  viewMode,
  title,
  entries,
  targets,
  activeSessionId,
  locale,
  t,
  onReorder,
  onViewModeChange,
  projectActions,
  workspacePathFor,
  pinnedProjectNameFor,
  remotePresenceByProfile,
  remoteScheduleFor,
  onOpenRemote,
  onOpenRemoteNewWindow,
  collapsedTargets,
  onToggleTarget,
  browsableTargetIds,
  reducedMotion,
  priorityContext,
  automationSchedules,
  scheduleGroupOwnerId,
  scheduleGroupFoldIntent,
  onScheduleGroupExpansionChange,
  onOpenSchedule,
  onRunSchedule,
  onToggleSchedule,
  onDeleteSchedule,
  ...callbacks
}: {
  readonly viewMode: SidebarLayout["pinnedViewMode"];
  readonly title: string;
  readonly entries: readonly SidebarPinnedEntry[];
  readonly collapsed: boolean;
  readonly onToggle: () => void;
  readonly targets: readonly TargetView[];
  readonly activeSessionId?: string;
  readonly locale: string;
  readonly t: Translator;
  readonly onReorder: (ids: readonly string[]) => void;
  readonly onViewModeChange: (viewMode: SidebarLayout["pinnedViewMode"]) => void;
  readonly projectActions: SidebarProjectActions;
  readonly workspacePathFor: (target: TargetView) => string;
  readonly pinnedProjectNameFor: (session: SessionView) => string;
  readonly remotePresenceByProfile: Readonly<Record<string, MachinePresenceView>>;
  readonly remoteScheduleFor: RemoteScheduleFor;
  readonly onOpenRemote: (profileId: string, sessionId: string) => void;
  readonly onOpenRemoteNewWindow?: (profileId: string, session: MachineSessionCacheView, presence: MachinePresenceView) => void;
  readonly collapsedTargets: ReadonlySet<string>;
  readonly onToggleTarget: (id: string) => void;
  readonly browsableTargetIds: ReadonlySet<string>;
  readonly reducedMotion: boolean;
} & SessionSectionCallbacks & SessionPriorityProps & SessionDisplayProps & ScheduleGroupPresentationProps): JSX.Element {
  const attentionEntries = collapsed ? entries.flatMap<SidebarPinnedSessionEntry>(entry => {
    if (entry.kind === "remoteSession") return remoteCachedStatus(entry.session) !== undefined ? [entry] : [];
    const attended = (session: SessionView) => {
      const status = sidebarSessionIndicatorState(session, priorityContext);
      return status !== undefined && status !== "running";
    };
    if (entry.kind === "session") return attended(entry.session) ? [entry] : [];
    return entry.sessions.filter(attended).map(session => ({ kind: "session" as const, id: session.id, session }));
  }) : [];
  const [viewMenu, setViewMenu] = useState<{ readonly x: number; readonly y: number }>();
  const viewTriggerRef = useRef<HTMLButtonElement>(null);
  const viewMenuRef = useRef<HTMLDivElement>(null);
  const viewMenuFocusTargetRef = useRef<"first" | "last">("first");
  const ViewIcon = SIDEBAR_PINNED_VIEW_OPTIONS.find((option) => option.value === viewMode)?.Icon ?? AlignJustify;
  useEffect(() => {
    if (viewMenu === undefined) return;
    const ownerDocument = viewTriggerRef.current?.ownerDocument;
    if (ownerDocument === undefined) return;
    const closeOutside = (event: globalThis.PointerEvent): void => {
      const target = event.target;
      if (target instanceof Node && (viewTriggerRef.current?.contains(target) === true || viewMenuRef.current?.contains(target) === true)) return;
      setViewMenu(undefined);
    };
    ownerDocument.addEventListener("pointerdown", closeOutside, true);
    return () => ownerDocument.removeEventListener("pointerdown", closeOutside, true);
  }, [viewMenu]);
  useLayoutEffect(() => {
    if (viewMenu === undefined) return;
    const popup = viewMenuRef.current;
    const ownerWindow = popup?.ownerDocument.defaultView;
    if (popup === null || popup === undefined || ownerWindow === null || ownerWindow === undefined) return;
    const frame = ownerWindow.requestAnimationFrame(() => {
      const items = popup.querySelectorAll<HTMLButtonElement>("[role^='menuitem']");
      (viewMenuFocusTargetRef.current === "last" ? items.item(items.length - 1) : items.item(0))?.focus({ preventScroll: true });
    });
    return () => ownerWindow.cancelAnimationFrame(frame);
  }, [viewMenu]);
  const openViewMenu = (focusTarget: "first" | "last" = "first"): void => {
    const trigger = viewTriggerRef.current;
    const ownerWindow = trigger?.ownerDocument.defaultView;
    if (trigger === null || trigger === undefined || ownerWindow === null || ownerWindow === undefined) return;
    viewMenuFocusTargetRef.current = focusTarget;
    setViewMenu(sidebarListMenuPosition(
      { kind: "trigger", right: trigger.getBoundingClientRect().right, bottom: trigger.getBoundingClientRect().bottom },
      { width: 168, height: 112 },
      { width: ownerWindow.innerWidth, height: ownerWindow.innerHeight }
    ));
  };
  const renderEntry = (entry: SidebarPinnedEntry): JSX.Element => {
    if (entry.kind === "session") {
      const { session } = entry;
      return <SessionRow
        session={session}
        active={session.id === activeSessionId}
        locale={locale}
        targetName={pinnedProjectNameFor(session)}
        showPinnedIdentity
        t={t}
        priorityContext={priorityContext}
        {...callbacks}
      />;
    }
    if (entry.kind === "remoteSession") {
      return <RemoteMachineSessionRow
        cache={entry.cache}
        session={entry.session}
        presence={remotePresenceByProfile[entry.cache.profileId] ?? "offline"}
        locale={locale}
        t={t}
        showPinnedIdentity
        sessionInfoFields={callbacks.sessionInfoFields}
        scheduleShortcut={remoteScheduleFor(entry.cache, entry.session)}
        onOpen={onOpenRemote}
        onOpenNewWindow={onOpenRemoteNewWindow}
      />;
    }
    const { target, sessions: targetSessions } = entry;
    const allTargetSessions = projectActions.allSessions.filter((session) => session.projectId === target.id);
    const projectCollapsed = collapsedTargets.has(target.id);
    const groupIndicatorState = sidebarGroupIndicatorState(targetSessions, priorityContext);
    const browsableSession = allTargetSessions.find((session) => session.targetId === target.id && session.id === activeSessionId)
      ?? allTargetSessions.find((session) => session.targetId === target.id);
    return <div className="pinned-project-entry">
      <div className="project-group">
        <ProjectGroupHeading
          target={target}
          sessions={allTargetSessions}
          displayedSessionCount={targetSessions.length}
          collapsed={projectCollapsed}
          indicator={groupIndicatorState}
          browsableSession={browsableSession !== undefined && browsableTargetIds.has(target.id) ? browsableSession : undefined}
          workspacePath={workspacePathFor(target)}
          t={t}
          onToggle={() => onToggleTarget(target.id)}
          onBrowseFiles={callbacks.onBrowseFiles}
          actions={projectActions}
        />
        <CollapsibleSessionRows
          sessions={targetSessions}
          activeSessionId={activeSessionId}
          locale={locale}
          collapsed={projectCollapsed}
          noDrag
          t={t}
          priorityContext={priorityContext}
          automationSchedules={automationSchedules}
          scheduleGroupOwnerId={`${scheduleGroupOwnerId}:${target.id}`}
          scheduleGroupFoldIntent={scheduleGroupFoldIntent}
          onScheduleGroupExpansionChange={onScheduleGroupExpansionChange}
          onOpenSchedule={onOpenSchedule}
          onRunSchedule={onRunSchedule}
          onToggleSchedule={onToggleSchedule}
          onDeleteSchedule={onDeleteSchedule}
          {...callbacks}
        />
      </div>
    </div>;
  };
  return <section className={cx("session-section", "session-section--pinned", `sidebar-view--${viewMode}`)} aria-label={title}>
    <h2 className="session-section__interactive-heading">
      <button type="button" className="session-section__heading-label" aria-expanded={!collapsed} onClick={onToggle}>{title}</button>
      <span className="session-section__heading-actions">
        <IconButton className="session-section__heading-action" label={t(collapsed ? "nav.expandPinned" : "nav.collapsePinned")} aria-expanded={!collapsed} onClick={onToggle}>
          {collapsed ? <ChevronRight aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
        </IconButton>
        <IconButton buttonRef={viewTriggerRef} className="session-section__heading-action" label={t("nav.pinnedDisplay")} aria-haspopup="menu" aria-expanded={viewMenu !== undefined} onClick={() => viewMenu === undefined ? openViewMenu() : setViewMenu(undefined)} onKeyDown={(event) => {
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          event.preventDefault();
          openViewMenu(event.key === "ArrowUp" ? "last" : "first");
        }}>
          <ViewIcon aria-hidden="true" />
        </IconButton>
      </span>
    </h2>
    {collapsed && attentionEntries.length > 0 && <div role="list" aria-label={title}>
      {attentionEntries.map(entry => <div key={entry.id} role="listitem">{renderEntry(entry)}</div>)}
    </div>}
    {!collapsed && (viewMode === "card"
      ? <PinnedCardMasonry
          items={entries}
          getId={(entry) => entry.id}
          onReorder={onReorder}
          renderItem={renderEntry}
          reducedMotion={reducedMotion}
          isFullWidth={(entry) => entry.kind === "project"}
          filter="input, textarea, select, a, .session-menu, [data-no-drag]"
          ariaLabel={title}
        />
      : <SortableList
          items={entries}
          getId={(entry) => entry.id}
          onReorder={onReorder}
          renderItem={renderEntry}
          reducedMotion={reducedMotion}
          filter="input, textarea, select, a, .session-menu, [data-no-drag]"
          className="session-section__sortable-sessions"
          role="list"
          ariaLabel={title}
        />)}
    {viewMenu !== undefined && viewTriggerRef.current !== null && createPortal(<div
      ref={viewMenuRef}
      className="sidebar-list-settings__menu sidebar-list-settings__menu--compact"
      role="menu"
      aria-label={t("nav.pinnedDisplay")}
      style={{ left: viewMenu.x, top: viewMenu.y }}
      onKeyDown={(event) => {
        if (event.key === "Escape" || event.key === "Tab") {
          if (event.key === "Escape") event.preventDefault();
          setViewMenu(undefined);
          if (event.key === "Escape") viewTriggerRef.current?.focus({ preventScroll: true });
          return;
        }
        const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("[role^='menuitem']")];
        const activeIndex = items.indexOf(event.currentTarget.ownerDocument.activeElement as HTMLButtonElement);
        const nextIndex = event.key === "ArrowDown"
          ? (activeIndex + 1 + items.length) % items.length
          : event.key === "ArrowUp"
            ? (activeIndex - 1 + items.length) % items.length
            : event.key === "Home"
              ? 0
              : event.key === "End"
                ? items.length - 1
                : undefined;
        if (nextIndex === undefined || items.length === 0) return;
        event.preventDefault();
        items[nextIndex]?.focus({ preventScroll: true });
      }}
    >
      {SIDEBAR_PINNED_VIEW_OPTIONS.map(({ value, label, Icon }) => <button type="button" role="menuitemradio" aria-checked={viewMode === value} key={value} onClick={() => {
        onViewModeChange(value);
        setViewMenu(undefined);
      }}>
        <Icon className="sidebar-list-settings__option-icon" aria-hidden="true" /><span>{t(label)}</span>{viewMode === value && <Check aria-hidden="true" />}
      </button>)}
    </div>, viewTriggerRef.current.ownerDocument.body)}
  </section>;
}

function SidebarDeviceSection({ profileId, name, presence, collapsed, t, onToggle, children }: {
  readonly profileId: string;
  readonly name: string;
  readonly presence: MachinePresenceView;
  readonly collapsed: boolean;
  readonly t: Translator;
  readonly onToggle: () => void;
  readonly children: ReactNode;
}): JSX.Element {
  const presenceLabel = machinePresenceText(presence, t);
  return <section className="sidebar-device-section" data-machine-profile={profileId} aria-label={name}>
    <button type="button" className="sidebar-device-section__header" aria-expanded={!collapsed} aria-label={t(collapsed ? "nav.expandDeviceTasks" : "nav.collapseDeviceTasks", { name })} onClick={onToggle}>
      {collapsed ? <ChevronRight aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
      <Laptop aria-hidden="true" />
      <span>{name}</span>
      {presence !== "current" && presence !== "online" && <><i aria-hidden="true" /><small>{presenceLabel}</small></>}
    </button>
    {!collapsed && <div className="sidebar-device-section__content">{children}</div>}
  </section>;
}

function SidebarInboxSection({ title, collapsed, onToggle, empty, t, children }: {
  readonly title: string;
  readonly collapsed: boolean;
  readonly onToggle: () => void;
  readonly empty: string | undefined;
  readonly t: Translator;
  readonly children: readonly ReactNode[];
}): JSX.Element {
  const headingId = useId();
  const rowsId = useId();
  const [expanded, setExpanded] = useState(false);
  const rows = expanded ? children : children.slice(0, 20);
  return <section className="session-section session-section--flat sidebar-inbox-section" aria-labelledby={headingId}>
    <h2 id={headingId}><button className="sidebar-device-section__header" type="button" aria-expanded={!collapsed}
      aria-controls={rowsId} onClick={onToggle}>
      {collapsed ? <ChevronRight aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}<span>{title}</span><small>{children.length}</small>
    </button></h2>
    <div id={rowsId} hidden={collapsed}>{!collapsed && <>
      {rows.length > 0 ? <ul>{rows}</ul> : empty && <p className="sidebar__empty">{empty}</p>}
      {rows.length < children.length && <button className="session-list-show-all" type="button"
        onClick={() => setExpanded(true)}>{t("nav.showAllTasks", { count: children.length })}</button>}
    </>}</div>
  </section>;
}

function RemoteMachineSessionRow({ cache, session, presence, locale, t, showPinnedIdentity, sessionInfoFields, scheduleShortcut, inboxDetail, inboxActions, onOpen, onOpenNewWindow }: {
  readonly cache: MachineCacheView;
  readonly session: MachineSessionCacheView;
  readonly presence: MachinePresenceView;
  readonly locale: string;
  readonly t: Translator;
  readonly showPinnedIdentity?: boolean;
  readonly sessionInfoFields: readonly SidebarSessionInfoField[];
  readonly scheduleShortcut?: RemoteScheduleShortcut;
  readonly inboxDetail?: string;
  readonly inboxActions?: ReactNode;
  readonly onOpen: (profileId: string, sessionId: string) => void;
  readonly onOpenNewWindow?: (profileId: string, session: MachineSessionCacheView, presence: MachinePresenceView) => void;
}): JSX.Element {
  const presenceLabel = machinePresenceText(presence, t);
  const stateLabel = sessionStateLabel(session.state, t);
  const cachedStatus = remoteCachedStatus(session);
  const project = session.project?.name;
  const showProjectIcon = project !== undefined && sessionInfoFields.includes("project");
  const location = showPinnedIdentity || showProjectIcon ? remotePinnedTaskLocation(cache, session, t) : session.targetName ?? cache.name;
  const RowIcon = showPinnedIdentity && sidebarRemoteNavigationProject(session) || showProjectIcon ? FolderOpen : MessageSquare;
  const identity = sidebarIdentityPieces(sessionInfoFields, { projectName: project, backend: session.backendName ?? session.backendId,
    automation: session.automationLabel ?? scheduleShortcut?.name, teammate: session.teammateTask ? t("nav.sessionInfoTeammate") : undefined, remote: cache.name });
  const identityLabel = identity.length ? ` · ${[...new Set(identity.map(piece => piece.text))].join(" · ")}` : "";
  return <li className="session-row session-row--remote" data-sidebar-session-row="true">
    <button
      className="session-row__main"
      type="button"
      data-session-id={session.id}
      data-machine-profile={cache.profileId}
      title={`${session.name} · ${showPinnedIdentity ? location : cache.name} · ${stateLabel} · ${formatRelativeTime(session.lastActivityAt, locale)}`}
      aria-label={showPinnedIdentity || identity.length || RowIcon === FolderOpen
        ? `${session.name} · ${location} · ${stateLabel} · ${presenceLabel}${identityLabel}${inboxDetail ? ` · ${inboxDetail}` : ""}` : undefined}
      onMouseDown={preventMiddleClickAutoscroll}
      onClick={(event) => {
        if (onOpenNewWindow !== undefined && isSidebarNewWindowActivation(event)) {
          event.preventDefault();
          onOpenNewWindow(cache.profileId, session, presence);
          return;
        }
        onOpen(cache.profileId, session.id);
      }}
      onAuxClick={(event) => {
        if (onOpenNewWindow === undefined || event.button !== 1) return;
        event.preventDefault();
        event.stopPropagation();
        onOpenNewWindow(cache.profileId, session, presence);
      }}
    >
      <RowIcon className="session-row__agent" aria-hidden="true" data-task-identity={showProjectIcon ? "project" : undefined} />
      <span className="session-row__copy"><span className="session-row__title-line"><SidebarTitleMarquee title={session.name}>{session.name}</SidebarTitleMarquee><TaskTagDots tags={session.taskTags} t={t} /><SidebarIdentityMarks pieces={identity} t={t} /></span><small>{inboxDetail ?? `${location} · ${stateLabel}`}</small></span>
      {sidebarTaskPinned(session) && <Pin className="session-row__pin" aria-label={t("session.pin")} />}
      <span className="session-row__right-slot">{cachedStatus === undefined ? <span
        className={cx("remote-machine-session__presence", presence !== "online" && "is-offline")}
        role="img"
        aria-label={`${cache.name}: ${presenceLabel}`}
      /> : <SidebarRightStatusIndicator status={cachedStatus} active={false} t={t} />}</span>
    </button>
    {scheduleShortcut !== undefined && <IconButton className="remote-machine-session__schedule"
      label={t("nav.openSchedule", { name: scheduleShortcut.name })} onClick={scheduleShortcut.open}><CalendarClock aria-hidden="true" /></IconButton>}
    {inboxActions}
  </li>;
}

function remotePinnedTaskLocation(cache: MachineCacheView, session: MachineSessionCacheView, t: Translator): string {
  const projectName = session.project === null ? t("nav.dialogue") : sidebarRemoteNavigationProject(session)?.name;
  return projectName === undefined ? cache.name : `${projectName} · ${cache.name}`;
}

function sidebarRemoteNavigationProject(session: MachineSessionCacheView): { readonly key: string; readonly name: string } | undefined {
  if (session.project !== undefined) {
    return session.project === null ? undefined : { key: `id:${session.project.id}`, name: session.project.name };
  }
  return session.targetName === undefined ? undefined : { key: `legacy:${session.targetName}`, name: session.targetName };
}

function RemoteMachineSessionSections({ caches, entries, presenceByProfile, grouped, collapsedProfileIds, locale, t, remoteScheduleFor, sessionInfoFields, onToggleProfile, onOpen, onOpenNewWindow }: {
  readonly caches: readonly MachineCacheView[];
  readonly entries: readonly SidebarRemoteTaskEntry[];
  readonly presenceByProfile: Readonly<Record<string, MachinePresenceView>>;
  readonly grouped: boolean;
  readonly collapsedProfileIds: ReadonlySet<string>;
  readonly locale: string;
  readonly t: Translator;
  readonly remoteScheduleFor: RemoteScheduleFor;
  readonly sessionInfoFields: readonly SidebarSessionInfoField[];
  readonly onToggleProfile: (profileId: string) => void;
  readonly onOpen: (profileId: string, sessionId: string) => void;
  readonly onOpenNewWindow?: (profileId: string, session: MachineSessionCacheView, presence: MachinePresenceView) => void;
}): JSX.Element {
  const sorted = (values: typeof entries): typeof entries => [...values].sort((left, right) =>
    right.session.lastActivityAt - left.session.lastActivityAt
    || left.session.name.localeCompare(right.session.name));
  const renderRows = (values: typeof entries): JSX.Element => <ul>{sorted(values).map(({ cache, session }) => <RemoteMachineSessionRow
    cache={cache}
    session={session}
    presence={presenceByProfile[cache.profileId] ?? "offline"}
    locale={locale}
    t={t}
    sessionInfoFields={sessionInfoFields}
    scheduleShortcut={remoteScheduleFor(cache, session)}
    onOpen={onOpen}
    onOpenNewWindow={onOpenNewWindow}
    key={`${cache.profileId}:${session.id}`}
  />)}</ul>;
  if (!grouped) return <div className="remote-machine-session-sections">
    {entries.length > 0 && <section className="session-section session-section--remote" aria-label={t("nav.remoteTasks")}>
      <h2><span>{t("nav.remoteTasks")}</span></h2>
      {renderRows(entries)}
    </section>}
  </div>;
  return <div className="remote-machine-session-sections">{caches.map((cache) => {
    const values = entries.filter((entry) => entry.cache.profileId === cache.profileId);
    if (values.length === 0) return null;
    return <SidebarDeviceSection
      profileId={cache.profileId}
      name={cache.name}
      presence={presenceByProfile[cache.profileId] ?? "offline"}
      collapsed={collapsedProfileIds.has(cache.profileId)}
      t={t}
      onToggle={() => onToggleProfile(cache.profileId)}
      key={cache.profileId}
    >{renderRows(values)}</SidebarDeviceSection>;
  })}</div>;
}

interface ScheduleGroupPresentationProps {
  readonly automationSchedules: readonly ScheduleView[];
  readonly scheduleGroupOwnerId: string;
  readonly scheduleGroupFoldIntent?: { readonly revision: number; readonly collapsed: boolean };
  readonly onScheduleGroupExpansionChange: () => void;
  readonly onOpenSchedule: (schedule: ScheduleView) => void;
  readonly onRunSchedule?: (schedule: ScheduleView) => Promise<void>;
  readonly onToggleSchedule?: (schedule: ScheduleView) => Promise<void>;
  readonly onDeleteSchedule: (schedule: ScheduleView) => void;
}

function SessionCollectionSection({ groupBy, groupDialogue, ...props }: {
  readonly groupBy: SidebarLayout["groupBy"];
  readonly groupDialogue: boolean;
  readonly projectOrder: SidebarLayout["projectOrder"];
  readonly onReorderTargets: (ids: readonly string[]) => void;
  readonly reducedMotion: boolean;
  readonly title: string;
  readonly sessions: readonly SessionView[];
  readonly targets: readonly TargetView[];
  readonly activeSessionId?: string;
  readonly locale: string;
  readonly collapsedTargets: ReadonlySet<string>;
  readonly collapsedDialogue: boolean;
  readonly browsableTargetIds: ReadonlySet<string>;
  readonly t: Translator;
  readonly onToggleTarget: (id: string) => void;
  readonly onToggleDialogue: () => void;
  readonly projectActions: SidebarProjectActions;
  readonly workspacePathFor: (target: TargetView) => string;
} & SessionSectionCallbacks & SessionPriorityProps & SessionDisplayProps & ScheduleGroupPresentationProps): JSX.Element {
  const { projectActions, workspacePathFor, ...sectionProps } = props;
  if (groupBy === "flat") return <FlatSessionSection {...sectionProps} />;
  return <SessionSection groupDialogue={groupDialogue} projectActions={projectActions} workspacePathFor={workspacePathFor} {...sectionProps} />;
}

function FlatSessionSection({ title, sessions, targets, activeSessionId, locale, t, priorityContext, ...callbacks }: {
  readonly title: string;
  readonly sessions: readonly SessionView[];
  readonly targets: readonly TargetView[];
  readonly activeSessionId?: string;
  readonly locale: string;
  readonly t: Translator;
} & SessionSectionCallbacks & SessionPriorityProps & SessionDisplayProps & ScheduleGroupPresentationProps): JSX.Element {
  const targetNames = new Map(targets.filter((target) => !target.archived).map((target) => [target.id, target.name]));
  return <section className="session-section session-section--flat" aria-label={title}>
    <h2>{title}</h2>
    <CollapsibleSessionRows
      sessions={sessions}
      activeSessionId={activeSessionId}
      locale={locale}
      targetNameFor={(session) => (session.projectId === undefined ? undefined : targetNames.get(session.projectId)) ?? t("nav.dialogue")}
      t={t}
      priorityContext={priorityContext}
      {...callbacks}
    />
  </section>;
}

function CollapsibleSessionRows({ sessions, activeSessionId, locale, targetNameFor, collapsed = false, noDrag = false, t, priorityContext, automationSchedules, scheduleGroupOwnerId, scheduleGroupFoldIntent, onScheduleGroupExpansionChange, onOpenSchedule, onRunSchedule, onToggleSchedule, onDeleteSchedule, ...callbacks }: {
  readonly sessions: readonly SessionView[];
  readonly activeSessionId?: string;
  readonly locale: string;
  readonly targetNameFor?: (session: SessionView) => string | undefined;
  readonly collapsed?: boolean;
  readonly noDrag?: boolean;
  readonly t: Translator;
} & SessionSectionCallbacks & SessionPriorityProps & SessionDisplayProps & ScheduleGroupPresentationProps): JSX.Element | null {
  const [showAll, setShowAll] = useState(false);
  useEffect(() => {
    if (collapsed) setShowAll(false);
  }, [collapsed]);
  if (collapsed) return null;

  const entries = groupSidebarScheduleSessions(sessions, automationSchedules);
  const view = sidebarSessionListView({
    items: entries,
    showAll,
    isCurrent: (entry) => sidebarScheduleEntrySessions(entry).some((session) => session.id === activeSessionId),
    hasAttention: (entry) => sidebarScheduleEntrySessions(entry).some((session) => visibleSidebarAttention(session, priorityContext) !== undefined),
    activityAt: sidebarScheduleEntryActivityAt,
    nowMs: Date.now()
  });
  return <>
    <SidebarSessionEntryList
      entries={view.visibleItems}
      noDrag={noDrag}
      activeSessionId={activeSessionId}
      locale={locale}
      targetNameFor={targetNameFor}
      t={t}
      priorityContext={priorityContext}
      scheduleGroupOwnerId={scheduleGroupOwnerId}
      scheduleGroupFoldIntent={scheduleGroupFoldIntent}
      onScheduleGroupExpansionChange={onScheduleGroupExpansionChange}
      onOpenSchedule={onOpenSchedule}
      onRunSchedule={onRunSchedule}
      onToggleSchedule={onToggleSchedule}
      onDeleteSchedule={onDeleteSchedule}
      {...callbacks}
    />
    {view.overflowing && <button
      type="button"
      className="session-list-show-all"
      onClick={() => setShowAll(true)}
    >{t("nav.showAllTasks", { count: view.totalCount })}</button>}
  </>;
}

function SidebarSessionEntryList({ entries, noDrag, activeSessionId, locale, targetNameFor, t, priorityContext, scheduleGroupOwnerId, scheduleGroupFoldIntent, onScheduleGroupExpansionChange, onOpenSchedule, onRunSchedule, onToggleSchedule, onDeleteSchedule, ...callbacks }: {
  readonly entries: readonly SidebarScheduleSessionEntry[];
  readonly noDrag: boolean;
  readonly activeSessionId?: string;
  readonly locale: string;
  readonly targetNameFor?: (session: SessionView) => string | undefined;
  readonly t: Translator;
} & SessionSectionCallbacks & SessionPriorityProps & SessionDisplayProps & Omit<ScheduleGroupPresentationProps, "automationSchedules">): JSX.Element {
  const renderEntry = (entry: SidebarScheduleSessionEntry): JSX.Element => entry.kind === "session"
    ? <SessionRow
        key={entry.session.id}
        session={entry.session}
        active={entry.session.id === activeSessionId}
        locale={locale}
        targetName={targetNameFor?.(entry.session)}
        t={t}
        priorityContext={priorityContext}
        {...callbacks}
      />
    : <ScheduleSessionGroupRow
        key={`${scheduleGroupOwnerId}:${entry.group.key}`}
        group={entry.group}
        ownerId={scheduleGroupOwnerId}
        activeSessionId={activeSessionId}
        locale={locale}
        targetNameFor={targetNameFor}
        t={t}
        priorityContext={priorityContext}
        foldIntent={scheduleGroupFoldIntent}
        onExpansionChange={onScheduleGroupExpansionChange}
        onOpenSchedule={onOpenSchedule}
        onRunSchedule={onRunSchedule}
        onToggleSchedule={onToggleSchedule}
        onDeleteSchedule={onDeleteSchedule}
        {...callbacks}
      />;
  return <ul className="sidebar-session-entry-list" data-no-drag={noDrag ? "" : undefined}>{entries.map((entry, index) => <Fragment key={sidebarEntryKey(entry, index)}>{renderEntry(entry)}</Fragment>)}</ul>;
}

function ScheduleSessionGroupRow({ group, ownerId, activeSessionId, locale, targetNameFor, t, priorityContext, foldIntent, onExpansionChange, onOpenSchedule, onRunSchedule, onToggleSchedule, onDeleteSchedule, ...callbacks }: {
  readonly group: SidebarScheduleSessionGroup;
  readonly ownerId: string;
  readonly activeSessionId?: string;
  readonly locale: string;
  readonly targetNameFor?: (session: SessionView) => string | undefined;
  readonly t: Translator;
  readonly foldIntent?: { readonly revision: number; readonly collapsed: boolean };
  readonly onExpansionChange: () => void;
  readonly onOpenSchedule: (schedule: ScheduleView) => void;
  readonly onRunSchedule?: (schedule: ScheduleView) => Promise<void>;
  readonly onToggleSchedule?: (schedule: ScheduleView) => Promise<void>;
  readonly onDeleteSchedule: (schedule: ScheduleView) => void;
} & SessionSectionCallbacks & SessionPriorityProps & SessionDisplayProps): JSX.Element {
  const [expanded, setExpanded] = useState(() => readExpandedScheduleGroups(ownerId).has(group.key));
  const [showAll, setShowAll] = useState(false);
  const [runPending, setRunPending] = useState(false);
  const appliedFoldRevisionRef = useRef<number | undefined>(undefined);
  const previousShowAllRef = useRef(false);
  const showAllAnchorRef = useRef<{
    readonly originActiveSessionId: string | null;
    hasFocusedGroup: boolean;
  } | null>(null);
  const collapsed = !expanded;
  useEffect(() => {
    if (foldIntent === undefined || appliedFoldRevisionRef.current === foldIntent.revision) return;
    appliedFoldRevisionRef.current = foldIntent.revision;
    const nextExpanded = !foldIntent.collapsed;
    setExpanded(nextExpanded);
    writeExpandedScheduleGroup(ownerId, group.key, nextExpanded);
    onExpansionChange();
  }, [foldIntent, group.key, onExpansionChange, ownerId]);
  useLayoutEffect(() => {
    if (collapsed) setShowAll(false);
  }, [collapsed]);
  const latest = group.sessions.reduce<SessionView | undefined>((current, session) => current === undefined || session.updatedAt > current.updatedAt ? session : current, undefined);
  const activeInGroup = activeSessionId !== undefined && group.sessions.some((session) => session.id === activeSessionId);
  const location = useContext(SidebarLocationContext);
  useRevealScheduleGroup(location, activeInGroup && collapsed, () => {
    appliedFoldRevisionRef.current = foldIntent?.revision;
    setExpanded(true);
    writeExpandedScheduleGroup(ownerId, group.key, true);
    onExpansionChange();
  });
  useEffect(() => {
    if (showAll && !previousShowAllRef.current) {
      showAllAnchorRef.current = {
        originActiveSessionId: activeSessionId ?? null,
        hasFocusedGroup: false
      };
    } else if (!showAll) {
      showAllAnchorRef.current = null;
    }
    previousShowAllRef.current = showAll;

    const anchor = showAllAnchorRef.current;
    if (!showAll || anchor === null) return;
    if (activeInGroup) {
      anchor.hasFocusedGroup = true;
      return;
    }
    if (anchor.hasFocusedGroup || (activeSessionId ?? null) !== anchor.originActiveSessionId) {
      setShowAll(false);
      showAllAnchorRef.current = null;
    }
  }, [activeInGroup, activeSessionId, showAll]);
  const indicator = collapsed
    ? sidebarGroupIndicatorState(group.sessions, priorityContext)
    : latest === undefined ? undefined : sidebarSessionIndicatorState(latest, priorityContext);
  const status = scheduleDisplayStatus(group.schedule);
  const attentionSessions = group.sessions.filter((session) => sidebarSessionIndicatorState(session, priorityContext) === "error");
  const expandedView = sidebarSessionListView({
    items: group.sessions,
    showAll,
    isCurrent: (session) => session.id === activeSessionId,
    hasAttention: (session) => sidebarSessionIndicatorState(session, priorityContext) !== undefined,
    activityAt: (session) => session.updatedAt,
    nowMs: Date.now()
  });
  const childSessions = collapsed ? (showAll ? attentionSessions : attentionSessions.slice(0, 5)) : expandedView.visibleItems;
  const overflowing = collapsed ? attentionSessions.length > childSessions.length : expandedView.overflowing;
  const totalCount = collapsed ? attentionSessions.length : expandedView.totalCount;
  const activeHidden = activeInGroup && !childSessions.some((session) => session.id === activeSessionId);
  const toggleExpanded = (): void => {
    const next = !expanded;
    setExpanded(next);
    writeExpandedScheduleGroup(ownerId, group.key, next);
    onExpansionChange();
  };
  const runNow = (): void => {
    if (runPending || onRunSchedule === undefined) return;
    setRunPending(true);
    void onRunSchedule(group.schedule).catch(() => undefined).finally(() => setRunPending(false));
  };
  return <li data-schedule-group-id={group.schedule.id} className={cx("schedule-session-group", activeHidden && "is-active")}>
    <div className="schedule-session-group__row">
      <IconButton className="schedule-session-group__toggle" label={t(expanded ? "nav.collapseScheduleRuns" : "nav.expandScheduleRuns", { name: group.schedule.name })} aria-expanded={expanded} onClick={toggleExpanded}>
        {expanded ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
      </IconButton>
      <IconButton className="schedule-session-group__schedule" label={t("nav.openSchedule", { name: group.schedule.name })} onClick={() => onOpenSchedule(group.schedule)}>
        <CalendarClock aria-hidden="true" />
        {(status === "paused" || status === "expired") && <Pause className="schedule-session-group__paused" aria-hidden="true" />}
        {group.schedule.unreadRunCount > 0 && <span className="schedule-session-group__unread" aria-label={t("scheduler.unreadRunCount", { count: group.schedule.unreadRunCount })}>{group.schedule.unreadRunCount}</span>}
      </IconButton>
      <button type="button" className="schedule-session-group__main" disabled={latest === undefined} onClick={() => { if (latest !== undefined) callbacks.onSelect(latest); }}>
        <span><strong>{group.schedule.name}</strong><small>{t("nav.scheduleRunCount", { count: group.sessions.length })}</small></span>
      </button>
      <span className="schedule-session-group__status">{indicator === undefined
        ? <span>{latest === undefined ? "" : formatRelativeTime(latest.updatedAt, locale)}</span>
        : <SidebarRightStatusIndicator status={indicator} active={activeHidden} t={t} />}
      </span>
      {onRunSchedule !== undefined && <IconButton className="schedule-session-group__run" disabled={runPending} disabledReason={runPending ? t("common.working") : undefined} label={t("scheduler.runNow")} onClick={runNow}>{runPending ? <LoaderCircle className="spin" aria-hidden="true" /> : <Play aria-hidden="true" />}</IconButton>}
      <ScheduleSessionGroupMenu
        schedule={group.schedule}
        t={t}
        onEdit={() => onOpenSchedule(group.schedule)}
        onToggle={onToggleSchedule === undefined || status === "expired" ? undefined : () => onToggleSchedule(group.schedule)}
        onArchive={group.schedule.revision && callbacks.onArchiveSchedule && group.sessions.some(session => !session.archived)
          ? () => callbacks.onArchiveSchedule?.(group.schedule) : undefined}
        onDelete={() => onDeleteSchedule(group.schedule)}
      />
    </div>
    {childSessions.length > 0 && <div className="schedule-session-group__children">
      <SidebarPlainSessionList sessions={childSessions} activeSessionId={activeSessionId} locale={locale} targetNameFor={targetNameFor} t={t} priorityContext={priorityContext} {...callbacks} />
      {overflowing && <button type="button" className="session-list-show-all" onClick={() => setShowAll(true)}>{t("nav.showAllTasks", { count: totalCount })}</button>}
    </div>}
  </li>;
}

function SidebarPlainSessionList({ sessions, activeSessionId, locale, targetNameFor, t, priorityContext, ...callbacks }: {
  readonly sessions: readonly SessionView[];
  readonly activeSessionId?: string;
  readonly locale: string;
  readonly targetNameFor?: (session: SessionView) => string | undefined;
  readonly t: Translator;
} & SessionSectionCallbacks & SessionPriorityProps & SessionDisplayProps): JSX.Element {
  const renderSession = (session: SessionView): JSX.Element => <SessionRow
    key={session.id}
    session={session}
    active={session.id === activeSessionId}
    locale={locale}
    targetName={targetNameFor?.(session)}
    t={t}
    priorityContext={priorityContext}
    {...callbacks}
  />;
  return <ul>{sessions.map((session) => renderSession(session))}</ul>;
}

function ScheduleSessionGroupMenu({ schedule, t, onEdit, onToggle, onArchive, onDelete }: {
  readonly onArchive?: () => void;
  readonly schedule: ScheduleView;
  readonly t: Translator;
  readonly onEdit: () => void;
  readonly onToggle?: () => Promise<void>;
  readonly onDelete: () => void;
}): JSX.Element {
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const close = (): void => { if (detailsRef.current !== null) detailsRef.current.open = false; };
  const run = (action: () => void | Promise<void>): void => {
    close();
    void Promise.resolve(action()).catch(() => undefined);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      detailsRef.current?.querySelector<HTMLElement>("summary")?.focus({ preventScroll: true });
      return;
    }
    const items = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled])') ?? [])];
    const current = items.indexOf(event.target as HTMLButtonElement);
    let next: HTMLButtonElement | undefined;
    if (event.key === "ArrowDown") next = items[(current + 1 + items.length) % items.length];
    else if (event.key === "ArrowUp") next = items[(current - 1 + items.length) % items.length];
    else if (event.key === "Home") next = items[0];
    else if (event.key === "End") next = items.at(-1);
    if (next === undefined) return;
    event.preventDefault();
    next.focus({ preventScroll: true });
  };
  return <details ref={detailsRef} className="schedule-session-group__menu" onToggle={(event) => {
    if (!event.currentTarget.open) return;
    event.currentTarget.ownerDocument.defaultView?.requestAnimationFrame(() => menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus({ preventScroll: true }));
  }}>
    <TipSummary label={`${t("common.more")} · ${schedule.name}`}><Ellipsis aria-hidden="true" /></TipSummary>
    <div ref={menuRef} role="menu" onKeyDown={onKeyDown}>
      <button type="button" role="menuitem" onClick={() => run(onEdit)}>{t("scheduler.edit")}</button>
      {onToggle !== undefined && <button type="button" role="menuitem" onClick={() => run(onToggle)}>{schedule.enabled ? t("common.disable") : t("common.enable")}</button>}
      {onArchive && <button type="button" role="menuitem" onClick={() => run(onArchive)}>{t("projects.archiveAll")}</button>}
      <button type="button" role="menuitem" className="danger-text" onClick={() => run(onDelete)}>{t("common.delete")}</button>
    </div>
  </details>;
}

function sidebarEntryKey(entry: SidebarScheduleSessionEntry | undefined, index: number): string {
  if (entry === undefined) return String(index);
  return entry.kind === "session" ? `session:${entry.session.id}` : `schedule:${entry.group.key}`;
}

const SIDEBAR_EXPANDED_SCHEDULE_GROUPS_PREFIX = "joko.sidebar.expandedScheduleGroups";

function readExpandedScheduleGroups(ownerId: string): ReadonlySet<string> {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(`${SIDEBAR_EXPANDED_SCHEDULE_GROUPS_PREFIX}.${ownerId}`) ?? "[]");
    return new Set(Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === "string") : []);
  } catch {
    return new Set();
  }
}

function writeExpandedScheduleGroup(ownerId: string, groupKey: string, expanded: boolean): void {
  const next = new Set(readExpandedScheduleGroups(ownerId));
  if (expanded) next.add(groupKey); else next.delete(groupKey);
  try { window.localStorage.setItem(`${SIDEBAR_EXPANDED_SCHEDULE_GROUPS_PREFIX}.${ownerId}`, JSON.stringify([...next])); } catch { /* Client storage can be unavailable. */ }
}

function useGroupMenu(t: Translator, height: number) {
  const headerRef = useRef<HTMLDivElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<{ readonly x: number; readonly y: number }>();
  useEffect(() => {
    if (menu === undefined) return;
    const ownerDocument = headerRef.current?.ownerDocument;
    if (ownerDocument === undefined) return;
    const closeOutside = (event: globalThis.PointerEvent): void => {
      const eventTarget = event.target;
      if (eventTarget instanceof Node && (menuRef.current?.contains(eventTarget) === true || moreRef.current?.contains(eventTarget) === true)) return;
      setMenu(undefined);
    };
    ownerDocument.addEventListener("pointerdown", closeOutside, true);
    return () => ownerDocument.removeEventListener("pointerdown", closeOutside, true);
  }, [menu]);
  useLayoutEffect(() => {
    if (menu === undefined) return;
    const frame = window.requestAnimationFrame(() => menuRef.current?.querySelector<HTMLButtonElement>("[role='menuitem']")?.focus({ preventScroll: true }));
    return () => window.cancelAnimationFrame(frame);
  }, [menu]);

  const openMenuAt = (anchor: SidebarListMenuAnchor): void => {
    const ownerWindow = headerRef.current?.ownerDocument.defaultView;
    if (ownerWindow === null || ownerWindow === undefined) return;
    setMenu(sidebarListMenuPosition(anchor, { width: 198, height }, { width: ownerWindow.innerWidth, height: ownerWindow.innerHeight }));
  };
  const runMenuAction = (action: () => void): void => {
    setMenu(undefined);
    action();
  };
  const menuKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === "Escape" || event.key === "Tab") {
      if (event.key === "Escape") event.preventDefault();
      setMenu(undefined);
      if (event.key === "Escape") moreRef.current?.focus({ preventScroll: true });
      return;
    }
    const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("[role='menuitem']:not(:disabled)")];
    const current = items.indexOf(event.currentTarget.ownerDocument.activeElement as HTMLButtonElement);
    const next = event.key === "ArrowDown" ? (current + 1 + items.length) % items.length
      : event.key === "ArrowUp" ? (current - 1 + items.length) % items.length
        : event.key === "Home" ? 0
          : event.key === "End" ? items.length - 1
            : undefined;
    if (next === undefined || items.length === 0) return;
    event.preventDefault();
    items[next]?.focus({ preventScroll: true });
  };
  const trigger = <IconButton
    buttonRef={moreRef}
    className="project-group__action"
    label={t("common.more")}
    aria-haspopup="menu"
    aria-expanded={menu !== undefined}
    onPointerDown={(event) => event.stopPropagation()}
    onClick={(event) => {
      event.stopPropagation();
      const rect = event.currentTarget.getBoundingClientRect();
      if (menu === undefined) openMenuAt({ kind: "trigger", right: rect.right, bottom: rect.bottom });
      else setMenu(undefined);
    }}
  ><Ellipsis aria-hidden="true" /></IconButton>;
  const renderMenu = (name: string, children: ReactNode) => menu !== undefined && createPortal(<div
      ref={menuRef}
      className="sidebar-list-settings__menu sidebar-project-actions-menu"
      role="menu"
      aria-label={name}
      style={{ left: menu.x, top: menu.y }}
      onKeyDown={menuKeyDown}
    >
      {children}
    </div>, document.body);
  return { headerRef, moreRef, openMenuAt, setMenu, runMenuAction, trigger, renderMenu };
}

function DialogueGroupHeading({ t, actions, children }: {
  readonly t: Translator;
  readonly actions: SidebarProjectActions;
  readonly children: ReactNode;
}): JSX.Element {
  const { headerRef, openMenuAt, runMenuAction, trigger, renderMenu } = useGroupMenu(t, 92);
  return <>
    <div ref={headerRef} className="project-group__heading" onContextMenu={event => {
      event.preventDefault();
      event.stopPropagation();
      openMenuAt({ kind: "point", x: event.clientX, y: event.clientY });
    }}>
      {children}
      {trigger}
    </div>
    {renderMenu(t("nav.dialogue"), <>
      <button type="button" role="menuitem" onClick={() => runMenuAction(actions.onSearchDialogues)}>
        <span>{t("nav.searchDialogues")}</span>
      </button>
      <button type="button" role="menuitem" disabled={!actions.onTaskBatch || !actions.dialogueBatch.sessions.length}
        title={actions.dialogueBatch.sessions.length ? undefined : t("projects.batchSkipped", actions.dialogueBatch.skipped)}
        onClick={() => runMenuAction(() => actions.onTaskBatch?.(actions.dialogueBatch))}>
        <span>{t(actions.showArchived ? "projects.unarchiveAll" : "projects.archiveAll")}</span>
      </button>
    </>)}
  </>;
}

function ProjectGroupHeading({ target, sessions, displayedSessionCount, collapsed, indicator, browsableSession, workspacePath, rail = false, t, onToggle, onBrowseFiles, actions }: {
  readonly target: TargetView;
  readonly sessions: readonly SessionView[];
  readonly displayedSessionCount: number;
  readonly collapsed: boolean;
  readonly indicator?: SidebarRightStatus;
  readonly browsableSession?: SessionView;
  readonly workspacePath: string;
  readonly rail?: boolean;
  readonly t: Translator;
  readonly onToggle: (viaKeyboard: boolean) => void;
  readonly onBrowseFiles: (session: SessionView) => void;
  readonly actions: SidebarProjectActions;
}): JSX.Element {
  const { headerRef, moreRef, openMenuAt, setMenu, runMenuAction, trigger, renderMenu } = useGroupMenu(t, 312);
  const renameRef = useRef<HTMLInputElement>(null);
  const renameCommittedRef = useRef(false);
  const restoreRenameFocusRef = useRef(false);
  const [editing, setEditing] = useState(false);
  const [editValue, setEditValue] = useState(target.name);
  const [removeConfirmation, setRemoveConfirmation] = useState(false);
  const [projectArchive, setProjectArchive] = useState<GetProjectArchivePreviewResponse | "failed">();
  const projectIcon = useDisplayedProjectIcon(target, actions.projectArtwork);
  const [archiveOnRemoval, setArchiveOnRemoval] = useState(false);
  const canReviewRemoval = target.projectArchivePreservesFiles === true && !target.archived && actions.getProjectArchivePreview !== undefined;
  const readRemovalReview = useEffectEvent((targetId: string, signal: AbortSignal) => actions.getProjectArchivePreview?.(targetId, signal));
  useEffect(() => {
    setProjectArchive(undefined);
    setArchiveOnRemoval(false);
    if (!removeConfirmation || !canReviewRemoval) return;
    const request = new AbortController();
    void readRemovalReview(target.id, request.signal)?.then(preview => {
      if (!request.signal.aborted) setProjectArchive(preview);
    }).catch(() => { if (!request.signal.aborted) setProjectArchive("failed"); });
    return () => request.abort();
  }, [removeConfirmation, canReviewRemoval, target.id, target.revision]);
  const removalReview = canReviewRemoval && projectArchive !== "failed" && projectArchive?.targetId === target.id
    && projectArchive.targetRevision?.value === target.revision ? projectArchive : undefined;
  const removalCandidates = removalReview?.members.filter(member => member.blocker === ProjectArchiveBlocker.UNSPECIFIED) ?? [];
  const removalSkipped = (removalReview?.members.length ?? 0) - removalCandidates.length;
  const removalSchedules = removalCandidates.reduce((count, member) => count + member.activeScheduleCount, 0);
  const removalScheduleNames = removalCandidates.flatMap(member => member.activeScheduleNames).slice(0, 20);
  const archiveRemoval = archiveOnRemoval && removalCandidates.length > 0 ? removalReview : undefined;
  const archiveBatch = selectTaskBatch(target.name, { case: "project",
    value: { targetId: target.id, targetRevision: { value: target.revision } } }, sessions, !actions.showArchived);
  const { skipped } = archiveBatch;
  const skipReason = !archiveBatch.sessions.length && skipped.pinned + skipped.running > 0 ? t("projects.batchSkipped", skipped) : undefined;
  const canSetArchived = actions.onTaskBatch !== undefined && archiveBatch.sessions.length > 0;
  const activeSessionCount = sessions.filter((session) => session.state === "running" || session.state === "waiting" || session.state === "retrying").length;

  useLayoutEffect(() => {
    if (editing) {
      renameRef.current?.focus({ preventScroll: true });
      renameRef.current?.select();
      return;
    }
    if (!restoreRenameFocusRef.current) return;
    restoreRenameFocusRef.current = false;
    moreRef.current?.focus({ preventScroll: true });
  }, [editing]);
  const beginRename = (): void => {
    if (actions.onRenameTarget === undefined) return;
    setMenu(undefined);
    renameCommittedRef.current = false;
    setEditValue(target.name);
    setEditing(true);
  };
  const finishRename = (commit: boolean): void => {
    if (renameCommittedRef.current) return;
    renameCommittedRef.current = true;
    setEditing(false);
    const next = editValue.trim();
    if (commit && next !== "" && next !== target.name) actions.onRenameTarget?.(target, next);
  };
  const renderProjectHeader = (hover?: SidebarHoverCardTriggerProps<HTMLDivElement>): JSX.Element => <div
    ref={hover?.ref}
    role="button"
    tabIndex={editing ? -1 : 0}
    data-project-header={target.id}
    className={cx("project-group__header", rail && "project-group__header--rail", editing && "project-group__header--editing")}
    aria-expanded={!collapsed}
    aria-controls={hover?.["aria-controls"]}
    aria-haspopup={hover?.["aria-haspopup"]}
    onPointerEnter={hover?.onPointerEnter}
    onPointerLeave={hover?.onPointerLeave}
    onPointerDown={hover?.onPointerDown}
    onFocus={hover?.onFocus}
    onBlur={hover?.onBlur}
    onClick={() => { if (!editing) onToggle(false); }}
    onDoubleClick={(event) => {
      event.preventDefault();
      event.stopPropagation();
      beginRename();
    }}
    onKeyDown={(event) => {
      hover?.onKeyDown(event);
      if (event.defaultPrevented || editing || event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      onToggle(true);
    }}
  >
    {!rail && (collapsed ? <ChevronRight aria-hidden="true" /> : <ChevronDown aria-hidden="true" />)}
    {(rail || projectIcon) && <ProjectIcon value={projectIcon} fallback={<FolderKanban aria-hidden="true" />} />}
    {editing ? <input
      ref={renameRef}
      aria-label={t("projects.renameLabel")}
      value={editValue}
      maxLength={120}
      onChange={(event) => setEditValue(event.target.value)}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onBlur={() => finishRename(true)}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Enter" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          finishRename(true);
        } else if (event.key === "Escape") {
          event.preventDefault();
          restoreRenameFocusRef.current = true;
          finishRename(false);
        }
      }}
    /> : <span className="project-group__name">{target.name}</span>}
    {!editing && <>
      <small>{displayedSessionCount}</small>
      {collapsed && indicator !== undefined && <SidebarRightStatusIndicator status={indicator} active={false} t={t} />}
      {rail && <ChevronRight className="project-group__rail-chevron" aria-hidden="true" />}
    </>}
  </div>;

  return <>
    <div
      ref={headerRef}
      className="project-group__heading"
      onContextMenu={(event) => {
        if (editing) {
          event.stopPropagation();
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        openMenuAt({ kind: "point", x: event.clientX, y: event.clientY });
      }}
    >
      {rail || editing ? renderProjectHeader() : <SidebarHoverCard<HTMLDivElement>
        interactive
        label={t("projects.details", { name: target.name })}
        className="sidebar-hover-card--project"
        trigger={renderProjectHeader}
      >
        <div className="sidebar-hover-card__project-header">
          <ProjectIcon value={projectIcon} fallback={<FolderOpen aria-hidden="true" />} />
          <strong>{target.name}</strong>
          <button
            type="button"
            className={cx("sidebar-hover-card__pin", target.pinned && "is-pinned")}
            aria-label={t(target.pinned ? "projects.unpin" : "projects.pin")}
            onClick={() => actions.onPinTarget(target)}
          ><Pin aria-hidden="true" /></button>
        </div>
        <div className="sidebar-hover-card__stats">
          <MessageSquare aria-hidden="true" />
          <span><strong>{sessions.length}</strong> {t("projects.tasks")}</span>
          <span aria-hidden="true">·</span>
          <span><strong>{activeSessionCount}</strong> {t("projects.activeTasks")}</span>
        </div>
        <div className="sidebar-hover-card__project-path">
          <FolderOpen aria-hidden="true" />
          <span>{workspacePath}</span>
        </div>
        <button
          type="button"
          className="sidebar-hover-card__edit"
          data-sidebar-hover-autofocus=""
          onClick={() => actions.onEditTarget(target)}
        ><Settings aria-hidden="true" />{t("projects.edit")}</button>
      </SidebarHoverCard>}
      {!editing && <>
        {actions.onNewTaskInTarget !== undefined && <IconButton
          className="project-group__action"
          label={t("projects.newTask")}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            actions.onNewTaskInTarget?.(target);
          }}
        ><SquarePen aria-hidden="true" /></IconButton>}
        {trigger}
      </>}
    </div>
    {renderMenu(target.name, <>
      {actions.onRenameTarget !== undefined && <button type="button" role="menuitem" onClick={beginRename}><span>{t("projects.rename")}</span></button>}
      <button type="button" role="menuitem" onClick={() => runMenuAction(() => actions.onPinTarget(target))}><span>{t(target.pinned ? "projects.unpin" : "projects.pin")}</span></button>
      <hr />
      <button type="button" role="menuitem" onClick={() => runMenuAction(() => actions.onSearchTarget(target))}><span>{t("projects.search")}</span></button>
      {browsableSession !== undefined && <button type="button" role="menuitem" onClick={() => runMenuAction(() => onBrowseFiles(browsableSession))}><span>{t("workspace.browseFiles", { name: target.name })}</span></button>}
      {actions.onCopyTargetLink !== undefined && <button type="button" role="menuitem" onClick={() => runMenuAction(() => actions.onCopyTargetLink?.(target))}><span>{t("projects.copyLink")}</span></button>}
      <hr />
      {actions.onRemoveTarget !== undefined && <button type="button" role="menuitem" onClick={() => runMenuAction(() => setRemoveConfirmation(true))}><span>{t("projects.removeFromSidebar")}</span></button>}
      <button type="button" role="menuitem" disabled={!canSetArchived} title={skipReason} aria-description={skipReason}
        onClick={() => runMenuAction(() => actions.onTaskBatch?.(archiveBatch))}>
        <span>{t(actions.showArchived ? "projects.unarchiveAll" : "projects.archiveAll")}</span>
      </button>
    </>)}
    <Modal
      danger
      open={removeConfirmation}
      title={t("projects.removeTitle", { name: target.name })}
      description={t("projects.removeBody")}
      size="small"
      dialogRole="alertdialog"
      restoreFocusFallback={() => moreRef.current}
      onClose={() => setRemoveConfirmation(false)}
    >
      {canReviewRemoval && projectArchive === undefined && <p role="status">{t("common.loading")}</p>}
      {canReviewRemoval && projectArchive !== undefined && removalReview === undefined && <p role="status">{t("projects.archiveRemovalReviewFailed")}</p>}
      {removalCandidates.length > 0 && <label className="setting-row"><span>{t("projects.archiveOnRemoval", { count: removalCandidates.length })}</span>
        <CheckboxControl checked={archiveOnRemoval} onChange={event => setArchiveOnRemoval(event.target.checked)} />
      </label>}
      {removalSkipped > 0 && <p>{t("projects.archiveRemovalSkipped", { count: removalSkipped })}</p>}
      {archiveRemoval !== undefined && removalSchedules > 0 && <div>
        <p role="status">{t("projects.archiveRemovalSchedules", { count: removalSchedules })}</p>
        <ul>{removalScheduleNames.map((name, index) => <li key={index}>{name}</li>)}</ul>
      </div>}
      <div className="modal__actions">
        <Button onClick={() => setRemoveConfirmation(false)}>{t("common.cancel")}</Button>
        <Button tone="danger" onClick={(event) => {
          setRemoveConfirmation(false);
          actions.onRemoveTarget?.(target, event.currentTarget, moreRef.current, archiveRemoval);
        }}>{t(archiveRemoval === undefined ? "common.remove" : "projects.removeAndArchive")}</Button>
      </div>
    </Modal>
  </>;
}

function SidebarRailLocalProjectRow({ entry, open, active, indicator, activeSessionId, browsableTargetIds, workspacePath, t, actions, onBrowseFiles, onOpen, onPointerLeave }: {
  readonly entry: Extract<SidebarRailProjectEntry, { readonly kind: "local" }>;
  readonly open: boolean;
  readonly active: boolean;
  readonly indicator?: SidebarRightStatus;
  readonly activeSessionId?: string;
  readonly browsableTargetIds: ReadonlySet<string>;
  readonly workspacePath: string;
  readonly t: Translator;
  readonly actions: SidebarProjectActions;
  readonly onBrowseFiles: (session: SessionView) => void;
  readonly onOpen: (projectId: string, trigger: HTMLElement, source: SidebarRailOpenSource) => void;
  readonly onPointerLeave: () => void;
}): JSX.Element {
  const rowRef = useRef<HTMLDivElement>(null);
  const allTargetSessions = actions.allSessions.filter((session) => session.projectId === entry.target.id);
  const browsableSession = allTargetSessions.find((session) => session.id === activeSessionId)
    ?? allTargetSessions[0];
  const openPanel = (source: SidebarRailOpenSource): void => {
    const trigger = rowRef.current?.querySelector<HTMLElement>(".project-group__header");
    if (trigger !== null && trigger !== undefined) onOpen(entry.id, trigger, source);
  };
  return <div
    ref={rowRef}
    className={cx("sidebar-rail-project", open && "is-open", active && "is-active")}
    onPointerEnter={() => openPanel("hover")}
    onPointerLeave={onPointerLeave}
  >
    <ProjectGroupHeading
      target={entry.target}
      sessions={allTargetSessions}
      displayedSessionCount={entry.sessions.length}
      collapsed={!open}
      indicator={indicator}
      browsableSession={browsableSession !== undefined && browsableTargetIds.has(entry.target.id) ? browsableSession : undefined}
      workspacePath={workspacePath}
      rail
      t={t}
      onToggle={keyboard => openPanel(keyboard ? "keyboard" : "pointer")}
      onBrowseFiles={onBrowseFiles}
      actions={actions}
    />
  </div>;
}

function SessionSection({ title, sessions, targets, activeSessionId, locale, collapsedTargets, collapsedDialogue, groupDialogue, browsableTargetIds, projectOrder, onReorderTargets, reducedMotion, t, onToggleTarget, onToggleDialogue, projectActions, workspacePathFor, priorityContext, ...callbacks }: {
  readonly title: string;
  readonly sessions: readonly SessionView[];
  readonly targets: readonly TargetView[];
  readonly activeSessionId?: string;
  readonly locale: string;
  readonly collapsedTargets: ReadonlySet<string>;
  readonly collapsedDialogue: boolean;
  readonly groupDialogue: boolean;
  readonly browsableTargetIds: ReadonlySet<string>;
  readonly projectOrder: SidebarLayout["projectOrder"];
  readonly onReorderTargets: (ids: readonly string[]) => void;
  readonly reducedMotion: boolean;
  readonly t: Translator;
  readonly onToggleTarget: (id: string) => void;
  readonly onToggleDialogue: () => void;
  readonly projectActions: SidebarProjectActions;
  readonly workspacePathFor: (target: TargetView) => string;
} & SessionSectionCallbacks & SessionPriorityProps & SessionDisplayProps & ScheduleGroupPresentationProps): JSX.Element {
  const hiddenProjectIds = new Set(targets.filter((target) => target.archived).map((target) => target.id));
  const groups = targets.filter((target) => !target.archived).map((target) => ({ target, sessions: sessions.filter((session) => session.projectId === target.id) }));
  const [showAllProjects, setShowAllProjects] = useState(false);
  const projectsView = sidebarSessionListView({
    items: groups,
    showAll: showAllProjects,
    minimumVisible: SIDEBAR_PROJECT_LIST_MINIMUM_VISIBLE,
    isCurrent: (group) => group.sessions.some((session) => session.id === activeSessionId),
    hasAttention: (group) => sidebarGroupIndicatorState(group.sessions, priorityContext) !== undefined
  });
  const dialogue = sessions.filter((session) => sidebarNavigationProjectId(session, hiddenProjectIds) === undefined);
  const renderGroup = ({ target, sessions: targetSessions }: (typeof groups)[number]): JSX.Element => {
    const allTargetSessions = projectActions.allSessions.filter((session) => session.projectId === target.id);
    const collapsed = collapsedTargets.has(target.id);
    const groupIndicatorState = sidebarGroupIndicatorState(targetSessions, priorityContext);
    const browsableSession = allTargetSessions.find((session) => session.targetId === target.id && session.id === activeSessionId)
      ?? allTargetSessions.find((session) => session.targetId === target.id);
    return (
      <div className="project-group" key={target.id}>
        <ProjectGroupHeading
          target={target}
          sessions={allTargetSessions}
          displayedSessionCount={targetSessions.length}
          collapsed={collapsed}
          indicator={groupIndicatorState}
          browsableSession={browsableSession !== undefined && browsableTargetIds.has(target.id) ? browsableSession : undefined}
          workspacePath={workspacePathFor(target)}
          t={t}
          onToggle={() => onToggleTarget(target.id)}
          onBrowseFiles={callbacks.onBrowseFiles}
          actions={projectActions}
        />
        <CollapsibleSessionRows
          sessions={targetSessions}
          activeSessionId={activeSessionId}
          locale={locale}
          collapsed={collapsed}
          noDrag
          t={t}
          priorityContext={priorityContext}
          {...callbacks}
        />
      </div>
    );
  };
  const renderDialogue = (): JSX.Element | null => {
    if (dialogue.length === 0) return null;
    if (!groupDialogue) return <div className="project-group project-group--dialogue project-group--dialogue-flat">
      <CollapsibleSessionRows
        sessions={dialogue}
        activeSessionId={activeSessionId}
        locale={locale}
        noDrag
        t={t}
        priorityContext={priorityContext}
        {...callbacks}
      />
    </div>;
    const groupIndicatorState = sidebarGroupIndicatorState(dialogue, priorityContext);
    return <div className="project-group project-group--dialogue">
      <DialogueGroupHeading t={t} actions={projectActions}>
        <div
          role="button"
          tabIndex={0}
          className="project-group__header"
          aria-expanded={!collapsedDialogue}
          onClick={onToggleDialogue}
          onKeyDown={(event) => {
            if (event.key !== "Enter" && event.key !== " ") return;
            event.preventDefault();
            onToggleDialogue();
          }}
        >
          {collapsedDialogue ? <ChevronRight aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
          <span className="project-group__name">{t("nav.dialogue")}</span>
          <small>{dialogue.length}</small>
          {collapsedDialogue && groupIndicatorState !== undefined && <SidebarRightStatusIndicator status={groupIndicatorState} active={false} t={t} />}
        </div>
      </DialogueGroupHeading>
      <CollapsibleSessionRows
        sessions={dialogue}
        activeSessionId={activeSessionId}
        locale={locale}
        collapsed={collapsedDialogue}
        noDrag
        t={t}
        priorityContext={priorityContext}
        {...callbacks}
      />
    </div>;
  };
  return (
    <section className="session-section" aria-label={title}>
      <h2>{title}</h2>
      <div className="session-section__projects">
        {projectOrder === "custom" ? <SortableList
          items={projectsView.visibleItems}
          getId={(group) => group.target.id}
          onReorder={onReorderTargets}
          renderItem={renderGroup}
          reducedMotion={reducedMotion}
          handle="[data-project-header]"
          className="session-section__sortable-projects"
        /> : projectsView.visibleItems.map(renderGroup)}
        {projectsView.overflowing && <button
          type="button"
          className="session-list-show-all"
          onClick={() => setShowAllProjects(true)}
        >{t("nav.showAllProjects", { count: projectsView.totalCount })}</button>}
        {renderDialogue()}
      </div>
    </section>
  );
}

function SessionRow({ session, active, locale, targetName, showPinnedIdentity, match, t, priorityContext, sessionInfoFields, sessionProfile, pairedDraftSessionIds, projectNameFor, environmentNameFor, automationNameFor, inboxMode, inboxComplete, inboxDetail, inboxCancel, onSelect, onRename, onSuggestTitle, canSuggestTitle, titleSuggestionOwnerKey, taskTags, onToggleTaskTag, onManageTaskTags, onPin, onArchive, onMarkUnread, onSnooze, onPrefetchRemoval, onDelete, onCopyTaskLink, onExportPortableSession, canExportPortableSession, onSplitSession, onOpenSessionWindow, canOpenSessionWindow, projectMenuTargets, movingSessionProjectIds, onMoveSessionProject, onCopyToAnotherNode, onOpenProjectSettings, selectedSessionIds }: {
  readonly session: SessionView;
  readonly active: boolean;
  readonly locale: string;
  readonly targetName?: string;
  readonly showPinnedIdentity?: boolean;
  readonly match?: SidebarFuzzyMatch;
  readonly inboxMode?: boolean;
  readonly inboxComplete?: (() => void) | undefined;
  readonly inboxDetail?: string | undefined;
  readonly inboxCancel?: (() => void) | undefined;
  readonly t: Translator;
} & SessionSectionCallbacks & SessionPriorityProps & SessionDisplayProps): JSX.Element {
  const projectName = projectNameFor(session);
  const showProjectIcon = sessionInfoFields.includes("project") && projectName !== undefined;
  const RowIcon = showPinnedIdentity && session.projectId !== undefined || showProjectIcon ? FolderOpen : MessageSquare;
  const pinnedLocation = showPinnedIdentity && targetName !== undefined ? ` · ${targetName}` : "";
  const sessionProfileId = sessionProfile?.id;
  const draftPreview = useProvisionalTaskPreview(sessionProfileId, session.id, session.provisionalDraftId);
  const archiveBlocker = peerWorktreeArchiveBlocker(session, !session.archived);
  if (session.provisionalDraftId) session = { ...session, name: draftPreview || t("session.unsent") };
  const hasPairedDraft = !active && !session.provisionalDraftId && !session.archived && pairedDraftSessionIds?.has(session.id) === true;
  const indicator = sidebarSessionIndicatorState(session, priorityContext);
  const stateLabel = session.provisionalDraftId ? t("session.unsent") : indicator === undefined
    ? sessionStateLabel(session.state, t)
    : sidebarRightStatusLabel(indicator, t);
  const infoPieces = sidebarSessionInfoPieces(session, sessionInfoFields, locale);
  const codeHostTooltip = codeHostPullRequestTooltip(session.codeHostPullRequests, t);
  const detailProjectName = projectName ?? t("nav.dialogue");
  const environmentName = environmentNameFor(session);
  const identity = sidebarIdentityPieces(sessionInfoFields, { projectName, backend: environmentName, automation: automationNameFor(session),
    teammate: hasPartnerTaskIdentity(session) ? t("nav.sessionInfoTeammate") : undefined,
    remote: session.remoteWorkspace === undefined ? undefined : t(session.remoteWorkspace.kind === "ssh" ? "nav.sessionInfoSsh" : "nav.sessionInfoDevicePeer") });
  const identityLabels = new Set([...(showProjectIcon && !showPinnedIdentity ? [projectName] : []), ...identity.map(piece => piece.text)]);
  const identityLabel = identityLabels.size ? ` · ${[...identityLabels].join(" · ")}` : "";
  const selected = selectedSessionIds.has(session.id);
  const rowRef = useRef<HTMLLIElement>(null);
  const mainButtonRef = useRef<HTMLButtonElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const renameContainerRef = useRef<HTMLDivElement>(null);
  const renameCommittedRef = useRef(false);
  const titleRequestRef = useRef(0);
  const titleAbortRef = useRef<AbortController | undefined>(undefined);
  const selectGeneratedTitleRef = useRef(false);
  const renameOwnerKey = JSON.stringify([titleSuggestionOwnerKey, session.id]);
  const renameOwnerRef = useRef(renameOwnerKey);
  renameOwnerRef.current = renameOwnerKey;
  const restoreRowFocusRef = useRef(false);
  const contextRequestSequenceRef = useRef(0);
  const [contextMenuRequest, setContextMenuRequest] = useState<SessionMenuContextRequest>();
  const [editingOwner, setEditingOwner] = useState<string>();
  const editing = editingOwner === renameOwnerKey;
  const [editValue, setEditValue] = useState(session.name);
  const [generatingTitle, setGeneratingTitle] = useState(false);
  const [titleNotice, setTitleNotice] = useState<string>();
  const supportsTitleSuggestion = canSuggestTitle(session);
  const invalidateTitleRequest = useCallback((): void => {
    titleRequestRef.current += 1;
    titleAbortRef.current?.abort();
    titleAbortRef.current = undefined;
    selectGeneratedTitleRef.current = false;
    setGeneratingTitle(false);
  }, []);
  useEffect(() => {
    invalidateTitleRequest();
    setEditingOwner(undefined);
    setTitleNotice(undefined);
  }, [invalidateTitleRequest, renameOwnerKey]);
  useEffect(() => {
    if (!supportsTitleSuggestion) invalidateTitleRequest();
  }, [invalidateTitleRequest, supportsTitleSuggestion]);
  useEffect(() => () => {
    titleRequestRef.current += 1;
    titleAbortRef.current?.abort();
  }, []);
  useEffect(() => {
    if (!active) return;
    const row = rowRef.current;
    if (row === null || row.closest("[data-sidebar-locating]") || typeof row.scrollIntoView !== "function") return;
    const reducedMotion = row.ownerDocument.defaultView?.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
    row.scrollIntoView({ block: "nearest", behavior: reducedMotion ? "auto" : "smooth" });
  }, [active]);
  useLayoutEffect(() => {
    if (editing) {
      renameInputRef.current?.focus({ preventScroll: true });
      renameInputRef.current?.select();
      return;
    }
    if (!restoreRowFocusRef.current) return;
    restoreRowFocusRef.current = false;
    mainButtonRef.current?.focus({ preventScroll: true });
  }, [editing]);
  useLayoutEffect(() => {
    if (!editing || !selectGeneratedTitleRef.current) return;
    selectGeneratedTitleRef.current = false;
    renameInputRef.current?.focus({ preventScroll: true });
    renameInputRef.current?.select();
  }, [editValue, editing, generatingTitle]);
  useEffect(() => () => cancelSessionWindowDragPreviewForSession(session.id), [session.id]);
  const activate = (event: ReactMouseEvent<HTMLButtonElement>): void => {
    if (editing || event.detail > 1) return;
    const modifiers: SessionSelectionModifiers = {
      metaKey: event.metaKey,
      ctrlKey: event.ctrlKey,
      shiftKey: event.shiftKey,
      altKey: event.altKey,
      button: event.button
    };
    onSelect(session, modifiers.metaKey || modifiers.ctrlKey || modifiers.shiftKey || modifiers.altKey ? modifiers : undefined);
  };
  const beginRename = (): void => {
    if (editing) return;
    invalidateTitleRequest();
    setTitleNotice(undefined);
    renameCommittedRef.current = false;
    restoreRowFocusRef.current = false;
    setContextMenuRequest(undefined);
    setEditValue(session.name);
    setEditingOwner(renameOwnerKey);
  };
  const commitRename = (restoreFocus: boolean): void => {
    if (renameCommittedRef.current || editingOwner !== renameOwnerRef.current) return;
    renameCommittedRef.current = true;
    invalidateTitleRequest();
    restoreRowFocusRef.current = restoreFocus;
    setEditingOwner(undefined);
    const name = editValue.trim();
    if (name !== "" && name !== session.name) onRename(session, name);
  };
  const cancelRename = (): void => {
    renameCommittedRef.current = true;
    invalidateTitleRequest();
    restoreRowFocusRef.current = true;
    setEditingOwner(undefined);
  };
  const commitRenameRef = useRef(commitRename);
  commitRenameRef.current = commitRename;
  useEffect(() => {
    if (!editing) return;
    const ownerDocument = renameContainerRef.current?.ownerDocument;
    if (ownerDocument === undefined) return;
    const commitOutside = (event: globalThis.PointerEvent): void => {
      if (renameContainerRef.current?.contains(event.target as Node)) return;
      commitRenameRef.current(false);
    };
    ownerDocument.addEventListener("pointerdown", commitOutside, true);
    return () => ownerDocument.removeEventListener("pointerdown", commitOutside, true);
  }, [editing]);
  const suggestTitle = async (): Promise<void> => {
    if (!editing || renameOwnerRef.current !== renameOwnerKey || onSuggestTitle === undefined || !supportsTitleSuggestion || titleAbortRef.current !== undefined) return;
    const abort = new AbortController();
    titleAbortRef.current = abort;
    const request = ++titleRequestRef.current;
    const owner = renameOwnerKey;
    const isCurrent = (): boolean => !abort.signal.aborted && titleRequestRef.current === request && renameOwnerRef.current === owner;
    setGeneratingTitle(true);
    setTitleNotice(undefined);
    try {
      const result = await onSuggestTitle(session, abort.signal);
      if (!isCurrent()) return;
      if (result.status === "ok" && result.title.trim() !== "") {
        selectGeneratedTitleRef.current = true;
        setEditValue(result.title.trim());
      } else {
        setTitleNotice(t(result.status === "no_material"
          ? "session.generateTitleNoMaterial"
          : result.status === "provider_unavailable"
            ? "session.generateTitleUnavailable"
            : "session.generateTitleFailed"));
      }
    } catch {
      if (isCurrent()) setTitleNotice(t("session.generateTitleFailed"));
    } finally {
      if (isCurrent()) {
        titleAbortRef.current = undefined;
        setGeneratingTitle(false);
      }
    }
  };
  const renameFromDoubleClick = (event: ReactMouseEvent<HTMLButtonElement>): void => {
    event.preventDefault();
    event.stopPropagation();
    beginRename();
  };
  return (
    <li
      ref={rowRef}
      className={cx("session-row", active && "is-active", selected && "is-selected", editing && titleNotice !== undefined && "has-rename-notice")}
      data-sidebar-session-row="true"
      onContextMenu={(event) => {
        if (editing) {
          event.stopPropagation();
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        setContextMenuRequest({ x: event.clientX, y: event.clientY, sequence: ++contextRequestSequenceRef.current });
      }}
    >
      {editing ? <div
        ref={renameContainerRef}
        className="session-row__main session-row__main--editing"
        data-session-id={session.id}
        aria-current={active ? "page" : undefined}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) commitRename(false);
        }}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          event.stopPropagation();
          cancelRename();
        }}
      >
        <MessageSquare className="session-row__agent" aria-hidden="true" />
        <span className="session-row__rename-field">
        <input
          ref={renameInputRef}
          className="session-row__rename-input"
          aria-label={t("session.rename")}
          value={editValue}
          maxLength={120}
          onChange={(event) => {
            invalidateTitleRequest();
            setTitleNotice(undefined);
            setEditValue(event.target.value);
          }}
          onClick={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
              event.preventDefault();
              event.stopPropagation();
              commitRename(true);
              return;
            }
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            cancelRename();
          }}
        />
        {supportsTitleSuggestion && <button
          type="button"
          className="session-row__rename-magic"
          aria-label={t("session.generateTitle")}
          aria-disabled={generatingTitle}
          aria-busy={generatingTitle}
          title={t(generatingTitle ? "session.generatingTitle" : "session.generateTitle")}
          onMouseDown={(event) => { event.preventDefault(); event.stopPropagation(); }}
          onPointerDown={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
          onClick={(event) => { event.stopPropagation(); void suggestTitle(); }}
        >{generatingTitle ? <LoaderCircle className="is-spinning" aria-hidden="true" /> : <Sparkles aria-hidden="true" />}</button>}
        </span>
        {titleNotice !== undefined && <span className="session-row__rename-notice" role="alert">{titleNotice}</span>}
      </div> : <SidebarHoverCard<HTMLButtonElement>
        label={t("session.details", { name: session.name })}
        className="sidebar-hover-card--task"
        trigger={(hover) => <button
        ref={(element) => {
          mainButtonRef.current = element;
          hover.ref(element);
        }}
        className="session-row__main"
        type="button"
        data-session-id={session.id}
        draggable={!session.archived}
        aria-current={active ? "page" : undefined}
        aria-describedby={hover["aria-describedby"]}
        aria-label={`${session.name}${pinnedLocation} · ${stateLabel} · ${formatRelativeTime(session.updatedAt, locale)}${identityLabel}${inboxDetail ? ` · ${inboxDetail}` : ""}${hasPairedDraft ? ` · ${t("session.draftBadge")}` : ""}${codeHostTooltip === "" ? "" : `\n${codeHostTooltip}`}`}
        onPointerEnter={hover.onPointerEnter}
        onPointerLeave={hover.onPointerLeave}
        onPointerDown={hover.onPointerDown}
        onMouseDown={preventMiddleClickAutoscroll}
        onFocus={hover.onFocus}
        onBlur={hover.onBlur}
        onKeyDown={hover.onKeyDown}
        onClick={activate}
        onAuxClick={(event) => {
          if (editing || event.button !== 1 || !canOpenSessionWindow) return;
          event.preventDefault();
          event.stopPropagation();
          onOpenSessionWindow(session);
        }}
        onDoubleClick={renameFromDoubleClick}
        onDragStart={(event) => {
          if (session.archived) {
            event.preventDefault();
            return;
          }
          const row = event.currentTarget.closest<HTMLElement>(".session-row");
          const ownerWindow = event.currentTarget.ownerDocument.defaultView;
          const nativePreviewStarted = row !== null && ownerWindow !== null && sessionProfileId !== undefined && startSessionWindowDragPreview({
            dataTransfer: event.dataTransfer,
            row,
            profileId: sessionProfileId,
            sessionId: session.id,
            label: session.name,
            hint: t("session.openNewWindow"),
            ownerWindow
          });
          try {
            if (nativePreviewStarted) event.dataTransfer.clearData();
            event.dataTransfer.effectAllowed = "copy";
            event.dataTransfer.setData(SESSION_SPLIT_DRAG_TYPE, session.id);
              writeSessionDragLink(event.dataTransfer, ownerWindow, nativePreviewStarted, sessionProfile, session.id, session.name);
          } catch {
            cancelSessionWindowDragPreviewForSession(session.id);
            row?.classList.remove("is-session-dragging");
            event.preventDefault();
            return;
          }
          if (!nativePreviewStarted) row?.classList.add("is-session-dragging");
        }}
        onDragEnd={(event) => {
          event.currentTarget.closest(".session-row")?.classList.remove("is-session-dragging");
          const ownerWindow = event.currentTarget.ownerDocument.defaultView;
          finishSessionWindowDragPreview(ownerWindow ?? undefined);
        }}
      >
        <RowIcon className="session-row__agent" aria-hidden="true" data-task-identity={showProjectIcon ? "project" : undefined} />
        <span className="session-row__copy"><span className="session-row__title-line"><SidebarTitleMarquee title={session.name}><HighlightedText value={session.name} ranges={match?.nameRanges ?? []} /></SidebarTitleMarquee>{hasPairedDraft && <span className="session-row__draft-badge" data-testid="session-draft-badge">{t("session.draftBadge")}</span>}<TaskTagDots tags={session.taskTags} t={t} /><PairedWorkerOriginMark origin={session.pairedWorkerOrigin} compact t={t} /><SidebarIdentityMarks pieces={identity} t={t} /></span>{sidebarTaskPinned(session) && session.summary !== undefined && <span className="session-row__summary">{session.summary}</span>}<small>{targetName !== undefined && <><HighlightedText value={targetName} ranges={match?.targetRanges ?? []} /> · </>}{inboxDetail ?? stateLabel}</small></span>
        {sidebarTaskPinned(session) && <Pin className="session-row__pin" aria-label={t("session.pin")} />}
        <span className="session-row__right-slot">{indicator === undefined
          ? infoPieces.map((piece) => <span className={cx("session-row__metadata", `session-row__metadata--${piece.field}`)} key={piece.field}>{piece.field === "pr"
            ? <CodeHostPullRequestSidebarBadge pullRequests={session.codeHostPullRequests} t={t} />
            : piece.field === "worktree" && session.worktree !== undefined
              ? <GitBranch className="session-row__worktree" aria-label={t("worktree.sessionBadge", { branch: session.worktree.branch })} />
              : piece.dateTime === undefined
                ? piece.text
                : <time dateTime={piece.dateTime}>{piece.text}</time>}
          </span>)
          : <SidebarRightStatusIndicator status={indicator} active={active} t={t} />}
        </span>
      </button>}
      >
        <div className="sidebar-hover-card__task-header">
          <strong>{session.name}</strong>
          <span className="sidebar-hover-card__environment" aria-label={t("session.environment", { name: environmentName })}>
            <Laptop aria-hidden="true" />
          </span>
          <time dateTime={new Date(session.updatedAt).toISOString()}>{formatRelativeTime(session.updatedAt, locale)}</time>
        </div>
        {codeHostTooltip !== "" && <div className="sidebar-hover-card__supplement">{codeHostTooltip}</div>}
        <div className="sidebar-hover-card__task-project">
          <FolderOpen aria-hidden="true" />
          <span>{detailProjectName}</span>
        </div>
      </SidebarHoverCard>}
      {!editing && <div className="session-row__actions">
      <SessionActionsMenu
        session={session}
        t={t}
        onStartRename={beginRename}
        taskTags={taskTags}
        onToggleTaskTag={onToggleTaskTag}
        onManageTaskTags={onManageTaskTags}
        onPin={onPin}
        onArchive={onArchive}
        onMarkUnread={onMarkUnread}
        onSnooze={onSnooze}
        onPrefetchRemoval={onPrefetchRemoval}
        onDelete={onDelete}
        onCopyTaskLink={onCopyTaskLink}
        onExportPortableSession={canExportPortableSession(session) ? onExportPortableSession : undefined}
        onSplitSession={onSplitSession}
        onOpenSessionWindow={onOpenSessionWindow}
        projectMenuTargets={projectMenuTargets}
        moving={movingSessionProjectIds.has(session.id)}
        onMoveSessionProject={onMoveSessionProject}
        onCopyToAnotherNode={onCopyToAnotherNode}
        onOpenProjectSettings={onOpenProjectSettings}
        contextMenuRequest={contextMenuRequest}
        onContextMenuRequestHandled={() => setContextMenuRequest(undefined)}
      />
      {inboxMode ? inboxComplete && <IconButton
        className="session-row__quick-archive" label={t(session.archived ? "session.unarchive" : session.inboxCompletion?.showCompleted ? "inbox.reopen" : "inbox.done")}
        onClick={inboxComplete}
      >{session.archived || session.inboxCompletion?.showCompleted ? <Undo2 aria-hidden="true" /> : <Check aria-hidden="true" />}</IconButton> : <IconButton
        className="session-row__quick-archive"
        label={session.archived ? t("session.unarchive") : t("session.archive")}
        disabled={archiveBlocker !== undefined}
        disabledReason={archiveBlocker === undefined ? undefined : t(archiveBlocker)}
        onPointerEnter={() => onPrefetchRemoval(session)}
        onFocus={() => onPrefetchRemoval(session)}
        onClick={() => onArchive(session)}
      >{session.archived ? <Undo2 aria-hidden="true" /> : <Archive aria-hidden="true" />}</IconButton>}
      {inboxCancel && <IconButton className="session-row__quick-archive" label={t("common.cancel")} onClick={inboxCancel}><X aria-hidden="true" /></IconButton>}
      </div>}
    </li>
  );
}

interface SessionMenuContextRequest {
  readonly x: number;
  readonly y: number;
  readonly sequence: number;
}

/** Only the eligible, open menu owns a timer. Updating the label in place
 * leaves focus, the current Session and the action's own live checks intact. */
function SessionSnoozeLabel({ deadline, ownerDocument, t }: {
  readonly deadline: number;
  readonly ownerDocument: Document;
  readonly t: Translator;
}): JSX.Element {
  const [now, setNow] = useState(Date.now);
  useLayoutEffect(() => {
    const ownerWindow = ownerDocument.defaultView;
    if (!ownerWindow || !Number.isFinite(deadline) || deadline <= 0) return;
    let timer: number | undefined;
    const refresh = (): void => {
      if (timer !== undefined) ownerWindow.clearTimeout(timer);
      const current = Date.now();
      setNow(current);
      timer = deadline > current && ownerDocument.visibilityState !== "hidden"
        ? ownerWindow.setTimeout(refresh, Math.max(1, Math.min(2_147_483_647, deadline - current)))
        : undefined;
    };
    refresh();
    ownerWindow.addEventListener("focus", refresh);
    ownerDocument.addEventListener("visibilitychange", refresh);
    return () => {
      if (timer !== undefined) ownerWindow.clearTimeout(timer);
      ownerWindow.removeEventListener("focus", refresh);
      ownerDocument.removeEventListener("visibilitychange", refresh);
    };
  }, [deadline, ownerDocument]);
  return <>{t(deadline > now ? "inbox.wake" : "inbox.snooze")}</>;
}

function SessionActionsMenu({ session, t, triggerHidden = false, remoteMode = false, writeActionsDisabled = false, statusHeader, restoreFocusRef, onOpenChange, onStartRename, taskTags, onToggleTaskTag, onManageTaskTags, onPin, onArchive, onMarkUnread, onSnooze, onPrefetchRemoval, onDelete, onCopyTaskLink, onExportPortableSession, onSplitSession, onOpenSessionWindow, projectMenuTargets, moving, onMoveSessionProject, onCopyToAnotherNode, onOpenProjectSettings, contextMenuRequest, onContextMenuRequestHandled }: {
  readonly session: SessionView;
  readonly t: Translator;
  readonly triggerHidden?: boolean;
  readonly remoteMode?: boolean;
  readonly writeActionsDisabled?: boolean;
  readonly statusHeader?: ReactNode;
  readonly restoreFocusRef?: RefObject<HTMLElement | null>;
  readonly onOpenChange?: (open: boolean) => void;
  readonly onStartRename: () => void;
  readonly taskTags: AppSnapshot["taskTags"];
  readonly onToggleTaskTag: (session: SessionView, tagId: string, attached: boolean) => void;
  readonly onManageTaskTags: (session: SessionView) => void;
  readonly onPin: (session: SessionView) => void;
  readonly onArchive: (session: SessionView) => void;
  readonly onMarkUnread?: (session: SessionView) => void;
  readonly onSnooze?: (session: SessionView) => void;
  readonly onPrefetchRemoval: (session: SessionView) => void;
  readonly onDelete: (session: SessionView) => void;
  readonly onCopyTaskLink: (session: SessionView) => void;
  readonly onExportPortableSession?: (session: SessionView) => void;
  readonly onSplitSession: (session: SessionView, side: "right" | "bottom") => void;
  readonly onOpenSessionWindow: (session: SessionView) => void;
  readonly projectMenuTargets: readonly TargetView[];
  readonly moving: boolean;
  readonly onMoveSessionProject: (session: SessionView, placement: SessionProjectNavigationPlacement) => void;
  readonly onCopyToAnotherNode?: (session: SessionView) => void;
  readonly onOpenProjectSettings?: (projectId: string) => void;
  readonly contextMenuRequest?: SessionMenuContextRequest;
  readonly onContextMenuRequestHandled: () => void;
}): JSX.Element {
  const archiveBlocker = peerWorktreeArchiveBlocker(session, !session.archived);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const hiddenAnchorRef = useRef<HTMLSpanElement>(null);
  const anchorElement = (): HTMLElement | null => triggerHidden ? hiddenAnchorRef.current : triggerRef.current;
  const menuRef = useRef<HTMLDivElement>(null);
  const projectTriggerRef = useRef<HTMLButtonElement>(null);
  const projectMenuRef = useRef<HTMLDivElement>(null);
  const focusTargetRef = useRef<"first" | "last">("first");
  const projectFocusTargetRef = useRef<"first" | "last">("first");
  const pointAnchorRef = useRef<{ readonly x: number; readonly y: number } | undefined>(undefined);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const menuId = useId();
  const projectMenuId = useId();
  const [position, setPosition] = useState<{ readonly x: number; readonly y: number }>();
  const [projectMenuPosition, setProjectMenuPosition] = useState<{ readonly x: number; readonly y: number }>();

  useEffect(() => {
    onOpenChangeRef.current?.(position !== undefined);
  }, [position]);

  const close = (restoreFocus: boolean): void => {
    setPosition(undefined);
    setProjectMenuPosition(undefined);
    pointAnchorRef.current = undefined;
    if (restoreFocus) (restoreFocusRef?.current ?? triggerRef.current)?.focus({ preventScroll: true });
  };
  const open = (focusTarget: "first" | "last" = "first"): void => {
    const trigger = anchorElement();
    const ownerWindow = trigger?.ownerDocument.defaultView;
    if (trigger === null || trigger === undefined || ownerWindow === null || ownerWindow === undefined) return;
    onPrefetchRemoval(session);
    focusTargetRef.current = focusTarget;
    pointAnchorRef.current = undefined;
    setProjectMenuPosition(undefined);
    setPosition(sidebarSessionMenuPosition(
      trigger.getBoundingClientRect(),
      {
        width: Math.min(SESSION_ACTION_MENU_WIDTH, Math.max(0, ownerWindow.innerWidth - (SESSION_ACTION_MENU_VIEWPORT_MARGIN * 2))),
        height: SESSION_ACTION_MENU_ESTIMATED_HEIGHT
      },
      { width: ownerWindow.innerWidth, height: ownerWindow.innerHeight }
    ));
  };
  const openProjectMenu = (focusTarget: "first" | "last" = "first"): void => {
    const trigger = projectTriggerRef.current;
    const ownerWindow = trigger?.ownerDocument.defaultView;
    if (trigger === null || trigger === undefined || ownerWindow === null || ownerWindow === undefined) return;
    projectFocusTargetRef.current = focusTarget;
    setProjectMenuPosition(sidebarSessionSubmenuPosition(
      trigger.getBoundingClientRect(),
      {
        width: Math.min(SESSION_PROJECT_MENU_WIDTH, Math.max(0, ownerWindow.innerWidth - (SESSION_ACTION_MENU_VIEWPORT_MARGIN * 2))),
        height: SESSION_PROJECT_MENU_ESTIMATED_HEIGHT
      },
      { width: ownerWindow.innerWidth, height: ownerWindow.innerHeight }
    ));
  };

  useEffect(() => {
    if (contextMenuRequest === undefined) return;
    onPrefetchRemoval(session);
    const ownerWindow = anchorElement()?.ownerDocument.defaultView;
    if (ownerWindow === null || ownerWindow === undefined) return;
    focusTargetRef.current = "first";
    pointAnchorRef.current = { x: contextMenuRequest.x, y: contextMenuRequest.y };
    setProjectMenuPosition(undefined);
    setPosition(clampSidebarMenuPosition(
      pointAnchorRef.current,
      {
        width: Math.min(SESSION_ACTION_MENU_WIDTH, Math.max(0, ownerWindow.innerWidth - (SESSION_ACTION_MENU_VIEWPORT_MARGIN * 2))),
        height: SESSION_ACTION_MENU_ESTIMATED_HEIGHT
      },
      { width: ownerWindow.innerWidth, height: ownerWindow.innerHeight }
    ));
    onContextMenuRequestHandled();
  }, [contextMenuRequest?.sequence]);

  useLayoutEffect(() => {
    if (position === undefined) return;
    const menu = menuRef.current;
    const trigger = anchorElement();
    const ownerWindow = trigger?.ownerDocument.defaultView;
    if (menu === null || trigger === null || trigger === undefined || ownerWindow === null || ownerWindow === undefined) return;
    const bounds = menu.getBoundingClientRect();
    const pointAnchor = pointAnchorRef.current;
    const clamped = pointAnchor === undefined
      ? sidebarSessionMenuPosition(
          trigger.getBoundingClientRect(),
          { width: bounds.width, height: bounds.height },
          { width: ownerWindow.innerWidth, height: ownerWindow.innerHeight }
        )
      : clampSidebarMenuPosition(
          pointAnchor,
          { width: bounds.width, height: bounds.height },
          { width: ownerWindow.innerWidth, height: ownerWindow.innerHeight }
        );
    if (clamped.x !== position.x || clamped.y !== position.y) setPosition(clamped);
    const frame = ownerWindow.requestAnimationFrame(() => {
      const items = menu.querySelectorAll<HTMLButtonElement>("[role='menuitem']:not([disabled]), [role='menuitemcheckbox']:not([disabled])");
      (focusTargetRef.current === "last" ? items.item(items.length - 1) : items.item(0))?.focus({ preventScroll: true });
    });
    return () => ownerWindow.cancelAnimationFrame(frame);
  }, [position]);

  useLayoutEffect(() => {
    if (projectMenuPosition === undefined) return;
    const menu = projectMenuRef.current;
    const trigger = projectTriggerRef.current;
    const ownerWindow = trigger?.ownerDocument.defaultView;
    if (menu === null || trigger === null || trigger === undefined || ownerWindow === null || ownerWindow === undefined) return;
    const bounds = menu.getBoundingClientRect();
    const clamped = sidebarSessionSubmenuPosition(
      trigger.getBoundingClientRect(),
      { width: bounds.width, height: bounds.height },
      { width: ownerWindow.innerWidth, height: ownerWindow.innerHeight }
    );
    if (clamped.x !== projectMenuPosition.x || clamped.y !== projectMenuPosition.y) setProjectMenuPosition(clamped);
    const frame = ownerWindow.requestAnimationFrame(() => {
      const items = menu.querySelectorAll<HTMLButtonElement>("[role='menuitem']:not([disabled])");
      (projectFocusTargetRef.current === "last" ? items.item(items.length - 1) : items.item(0))?.focus({ preventScroll: true });
    });
    return () => ownerWindow.cancelAnimationFrame(frame);
  }, [projectMenuPosition]);

  useEffect(() => {
    if (position === undefined) return;
    const trigger = anchorElement();
    const ownerDocument = trigger?.ownerDocument;
    const ownerWindow = ownerDocument?.defaultView;
    if (trigger === null || trigger === undefined || ownerDocument === undefined || ownerWindow === null || ownerWindow === undefined) return;
    const closeOutside = (event: globalThis.PointerEvent): void => {
      const target = event.target;
      if (target instanceof Node && ((!triggerHidden && trigger.contains(target)) || menuRef.current?.contains(target) === true || projectMenuRef.current?.contains(target) === true)) return;
      setPosition(undefined);
      setProjectMenuPosition(undefined);
    };
    const closeForViewportChange = (event: Event): void => {
      const target = event.target;
      if (event.type === "scroll" && target instanceof Node) {
        if (projectMenuRef.current?.contains(target)) return;
        if (menuRef.current?.contains(target)) {
          // Scrolling the parent moves the project submenu's trigger.
          setProjectMenuPosition(undefined);
          return;
        }
      }
      setPosition(undefined);
      setProjectMenuPosition(undefined);
    };
    ownerDocument.addEventListener("pointerdown", closeOutside, true);
    ownerDocument.addEventListener("scroll", closeForViewportChange, true);
    ownerWindow.addEventListener("resize", closeForViewportChange);
    return () => {
      ownerDocument.removeEventListener("pointerdown", closeOutside, true);
      ownerDocument.removeEventListener("scroll", closeForViewportChange, true);
      ownerWindow.removeEventListener("resize", closeForViewportChange);
    };
  }, [position, projectMenuPosition, triggerHidden]);

  const run = (action: (session: SessionView) => void): void => {
    setPosition(undefined);
    setProjectMenuPosition(undefined);
    action(session);
  };
  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("[role='menuitem']:not([disabled]), [role='menuitemcheckbox']:not([disabled])")];
    const activeIndex = items.indexOf(event.currentTarget.ownerDocument.activeElement as HTMLButtonElement);
    if (event.key === "ArrowRight" && event.currentTarget.ownerDocument.activeElement === projectTriggerRef.current) {
      event.preventDefault();
      event.stopPropagation();
      openProjectMenu();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
      return;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      close(true);
      return;
    }
    const nextIndex = event.key === "ArrowDown"
      ? (activeIndex + 1 + items.length) % items.length
      : event.key === "ArrowUp"
        ? (activeIndex - 1 + items.length) % items.length
        : event.key === "Home"
          ? 0
          : event.key === "End"
            ? items.length - 1
            : undefined;
    if (nextIndex === undefined || items.length === 0) return;
    event.preventDefault();
    items[nextIndex]?.focus({ preventScroll: true });
  };
  const onProjectMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("[role='menuitem']:not([disabled])")];
    const activeIndex = items.indexOf(event.currentTarget.ownerDocument.activeElement as HTMLButtonElement);
    if (event.key === "Escape" || event.key === "ArrowLeft") {
      event.preventDefault();
      event.stopPropagation();
      setProjectMenuPosition(undefined);
      projectTriggerRef.current?.focus({ preventScroll: true });
      return;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      close(true);
      return;
    }
    const nextIndex = event.key === "ArrowDown"
      ? (activeIndex + 1 + items.length) % items.length
      : event.key === "ArrowUp"
        ? (activeIndex - 1 + items.length) % items.length
        : event.key === "Home"
          ? 0
          : event.key === "End"
            ? items.length - 1
            : undefined;
    if (nextIndex === undefined || items.length === 0) return;
    event.preventDefault();
    items[nextIndex]?.focus({ preventScroll: true });
  };
  const move = (placement: SessionProjectNavigationPlacement): void => {
    setPosition(undefined);
    setProjectMenuPosition(undefined);
    onMoveSessionProject(session, placement);
  };

  const currentAnchor = anchorElement();
  const ownerDocument = currentAnchor?.ownerDocument ?? (typeof document === "undefined" ? undefined : document);
  const shortcutHint = sidebarNewWindowShortcutLabel(undefined, t);
  return <div className="session-menu" hidden={triggerHidden}>
    {triggerHidden
      ? <span ref={hiddenAnchorRef} aria-hidden="true" />
      : <IconButton
          buttonRef={triggerRef}
          label={t("a11y.sessionActions", { name: session.name })}
          aria-haspopup="menu"
          aria-expanded={position !== undefined}
          aria-controls={position === undefined ? undefined : menuId}
          onClick={() => position === undefined ? open() : close(false)}
          onKeyDown={(event) => {
            if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
            event.preventDefault();
            open(event.key === "ArrowUp" ? "last" : "first");
          }}
        ><Ellipsis aria-hidden="true" /></IconButton>}
    {position !== undefined && ownerDocument !== undefined && createPortal(<>
      <div
        ref={menuRef}
        id={menuId}
        className="menu-popover session-menu-popover"
        role="menu"
        aria-label={t("a11y.sessionActions", { name: session.name })}
        style={{ left: position.x, top: position.y }}
        onKeyDown={onMenuKeyDown}
      >
        {statusHeader}
        {(!session.archived || session.pinned) && <button type="button" role="menuitem" disabled={writeActionsDisabled} onClick={() => run(onPin)}>{session.pinned ? t("session.unpin") : t("session.pin")}</button>}
        <button type="button" role="menuitem" disabled={writeActionsDisabled} onClick={() => { close(false); onStartRename(); }}>{t("session.rename")}</button>
        {!remoteMode && taskTags.length > 0 && <>
          <div className="menu-separator" role="separator" />
          <div className="task-tag-menu-swatches" role="group" aria-label={t("taskTags.title")}>{taskTags.slice(0, 7).map((tag) => {
            const attached = session.taskTags?.some((candidate) => candidate.id === tag.id) === true;
            return <button key={tag.id} type="button" role="menuitemcheckbox" aria-checked={attached} aria-label={taskTagDisplayName(tag, t)} title={taskTagDisplayName(tag, t)} className="task-tag-menu-swatch" onClick={() => run((selected) => onToggleTaskTag(selected, tag.id, !attached))}>
              <TaskTagDot tag={tag} t={t} />{attached && <Check aria-hidden="true" />}
            </button>;
          })}</div>
        </>}
        {!remoteMode && <button type="button" role="menuitem" onClick={() => run(onManageTaskTags)}><Tags aria-hidden="true" />{t("taskTags.manage")}</button>}
        {!remoteMode && !session.archived && session.remoteWorkspace === undefined && <button
          ref={projectTriggerRef}
          type="button"
          role="menuitem"
          className="session-menu__submenu-trigger"
          aria-haspopup="menu"
          aria-expanded={projectMenuPosition !== undefined}
          aria-controls={projectMenuPosition === undefined ? undefined : projectMenuId}
          disabled={moving}
          onClick={() => projectMenuPosition === undefined ? openProjectMenu() : setProjectMenuPosition(undefined)}
        ><FolderKanban aria-hidden="true" /><span>{moving ? t("session.movingProject") : t("session.moveToProject")}</span><ChevronRight aria-hidden="true" /></button>}
        <div className="menu-separator" role="separator" />
        <button type="button" role="menuitem" onClick={() => run(onCopyTaskLink)}><Copy aria-hidden="true" />{t("session.copyTaskLink")}</button>
        {!remoteMode && onExportPortableSession !== undefined && <button type="button" role="menuitem" onClick={() => run(onExportPortableSession)}><FileOutput aria-hidden="true" />{t("session.exportPortable")}</button>}
        {!remoteMode && !session.archived && <button type="button" role="menuitem" onClick={() => { close(false); onSplitSession(session, "right"); }}><PanelRight aria-hidden="true" />{t("session.splitRight")}</button>}
        {!remoteMode && !session.archived && <button type="button" role="menuitem" onClick={() => { close(false); onSplitSession(session, "bottom"); }}><Rows2 aria-hidden="true" />{t("session.splitDown")}</button>}
        {(remoteMode || !session.archived) && <button type="button" role="menuitem" disabled={writeActionsDisabled} onClick={() => run(onOpenSessionWindow)}><ExternalLink aria-hidden="true" /><span>{t("session.openNewWindow")}</span><kbd className="session-menu__shortcut" aria-hidden="true">{shortcutHint}</kbd></button>}
        <div className="menu-separator" role="separator" />
        {onMarkUnread && !writeActionsDisabled && session.manualUnreadSupported && !session.archived && !session.attention?.unread
          && !session.activeRunId && !session.retryRunId && !session.compacting && !session.provisionalDraftId
          && (session.state === "idle" || session.state === "error") && (session.lastUserInputAt !== undefined || session.attention)
          && <button type="button" role="menuitem" onClick={() => run(onMarkUnread)}>
            <CircleDot aria-hidden="true" /><span>{t("session.markUnread")}</span>
          </button>}
        {!remoteMode && onSnooze && (session.inboxSnoozeAllowed || session.partnerSnoozeAllowed && !writeActionsDisabled) && <button type="button" role="menuitem" onClick={() => run(onSnooze)}>
          <Clock aria-hidden="true" /><SessionSnoozeLabel deadline={taskSnoozeDeadline(session.snooze)} ownerDocument={ownerDocument} t={t} />
        </button>}
        {!remoteMode && !session.archived && session.projectId !== undefined && session.remoteWorkspace === undefined && onOpenProjectSettings !== undefined && <>
          <button type="button" role="menuitem" onClick={() => { close(false); onOpenProjectSettings(session.projectId!); }}><Settings aria-hidden="true" />{t("session.projectSettings")}</button>
          <div className="menu-separator" role="separator" />
        </>}
        <button type="button" role="menuitem" disabled={writeActionsDisabled || archiveBlocker !== undefined}
          title={archiveBlocker === undefined ? undefined : t(archiveBlocker)} onClick={() => run(onArchive)}>
          {session.archived ? t("session.unarchive") : t("session.archive")}
          {archiveBlocker !== undefined && <small>{t("common.unavailable")}</small>}
        </button>
        <button type="button" role="menuitem" className="danger-text" disabled={writeActionsDisabled} onClick={() => run(onDelete)}>{t("session.delete")}</button>
      </div>
      {projectMenuPosition !== undefined && <div
        ref={projectMenuRef}
        id={projectMenuId}
        className="menu-popover session-project-menu-popover"
        role="menu"
        aria-label={t("session.moveToProject")}
        style={{ left: projectMenuPosition.x, top: projectMenuPosition.y }}
        onKeyDown={onProjectMenuKeyDown}
      >
        <strong className="session-project-menu__heading">{t("session.moveToProject")}</strong>
        <div className="session-project-menu__projects">
          {projectMenuTargets.map((target) => <button
            key={target.id}
            type="button"
            role="menuitem"
            disabled={session.projectId === target.id}
            aria-current={session.projectId === target.id ? "true" : undefined}
            onClick={() => move({ kind: "project", projectId: target.id })}
          ><ProjectIcon value={target.projectIcon} fallback={<FolderKanban aria-hidden="true" />} /><span>{target.name}</span>{session.projectId === target.id && <Check aria-hidden="true" />}</button>)}
          {projectMenuTargets.length === 0 && <small className="session-project-menu__empty">{t("session.noProjectsAvailable")}</small>}
        </div>
        <div className="menu-separator" role="separator" />
        <button
          type="button"
          role="menuitem"
          disabled={session.projectId === undefined}
          aria-current={session.projectId === undefined ? "true" : undefined}
          onClick={() => move({ kind: "dialogue" })}
        ><MessageSquare aria-hidden="true" /><span>{t("session.moveToDialogue")}</span>{session.projectId === undefined && <Check aria-hidden="true" />}</button>
        {onCopyToAnotherNode !== undefined && <>
          <div className="menu-separator" role="separator" />
          <button type="button" role="menuitem" onClick={() => run(onCopyToAnotherNode)}><Copy aria-hidden="true" /><span>{t("session.moveToAnotherNode")}</span></button>
        </>}
      </div>}
    </>, ownerDocument.body)}
  </div>;
}

export function sidebarSessionMenuPosition(
  trigger: Pick<DOMRect, "left" | "right" | "top">,
  menu: { readonly width: number; readonly height: number },
  viewport: { readonly width: number; readonly height: number }
): { readonly x: number; readonly y: number } {
  const maximumX = Math.max(SESSION_ACTION_MENU_VIEWPORT_MARGIN, viewport.width - SESSION_ACTION_MENU_VIEWPORT_MARGIN - menu.width);
  const right = trigger.right + SESSION_ACTION_MENU_OFFSET;
  const left = trigger.left - SESSION_ACTION_MENU_OFFSET - menu.width;
  const preferredX = right <= maximumX ? right : left;
  return clampSidebarMenuPosition({ x: preferredX, y: trigger.top + SESSION_ACTION_MENU_OFFSET }, menu, viewport);
}

export function sidebarSessionSubmenuPosition(
  trigger: Pick<DOMRect, "left" | "right" | "top">,
  menu: { readonly width: number; readonly height: number },
  viewport: { readonly width: number; readonly height: number }
): { readonly x: number; readonly y: number } {
  const maximumX = Math.max(SESSION_ACTION_MENU_VIEWPORT_MARGIN, viewport.width - SESSION_ACTION_MENU_VIEWPORT_MARGIN - menu.width);
  const right = trigger.right + SESSION_ACTION_MENU_OFFSET;
  const left = trigger.left - SESSION_ACTION_MENU_OFFSET - menu.width;
  return clampSidebarMenuPosition({
    x: right <= maximumX ? right : left,
    y: trigger.top
  }, menu, viewport);
}

export function sidebarListMenuPosition(
  anchor: SidebarListMenuAnchor,
  menu: { readonly width: number; readonly height: number },
  viewport: { readonly width: number; readonly height: number }
): { readonly x: number; readonly y: number } {
  return clampSidebarMenuPosition(anchor.kind === "trigger"
    ? { x: anchor.right - menu.width, y: anchor.bottom + SIDEBAR_LIST_MENU_OFFSET }
    : anchor, menu, viewport);
}

function clampSidebarMenuPosition(
  preferred: { readonly x: number; readonly y: number },
  menu: { readonly width: number; readonly height: number },
  viewport: { readonly width: number; readonly height: number }
): { readonly x: number; readonly y: number } {
  const maximumX = Math.max(SESSION_ACTION_MENU_VIEWPORT_MARGIN, viewport.width - SESSION_ACTION_MENU_VIEWPORT_MARGIN - menu.width);
  const maximumY = Math.max(SESSION_ACTION_MENU_VIEWPORT_MARGIN, viewport.height - SESSION_ACTION_MENU_VIEWPORT_MARGIN - menu.height);
  return {
    x: Math.min(maximumX, Math.max(SESSION_ACTION_MENU_VIEWPORT_MARGIN, preferred.x)),
    y: Math.min(maximumY, Math.max(SESSION_ACTION_MENU_VIEWPORT_MARGIN, preferred.y))
  };
}

function HighlightedText({ value, ranges }: { readonly value: string; readonly ranges: FuzzyTextMatch["ranges"] }): JSX.Element {
  if (ranges.length === 0) return <>{value}</>;
  const parts: JSX.Element[] = [];
  let cursor = 0;
  for (const range of ranges) {
    if (range.start > cursor) parts.push(<Fragment key={`text:${cursor}`}>{value.slice(cursor, range.start)}</Fragment>);
    parts.push(<mark key={`match:${range.start}`}>{value.slice(range.start, range.end)}</mark>);
    cursor = range.end;
  }
  if (cursor < value.length) parts.push(<Fragment key={`text:${cursor}`}>{value.slice(cursor)}</Fragment>);
  return <>{parts}</>;
}

export function sidebarTitleMarqueeMetrics(viewportWidth: number, contentWidth: number): {
  readonly overflowing: boolean;
  readonly shift: number;
  readonly viewportCount: number;
} {
  const viewport = Math.max(0, viewportWidth);
  const content = Math.max(0, contentWidth);
  const overflowing = content > viewport + 1;
  return {
    overflowing,
    shift: overflowing ? viewport - content : 0,
    viewportCount: overflowing ? Math.max(1, Math.ceil(content / Math.max(viewport, 1))) : 1
  };
}

export function SidebarTitleMarquee({ children, title }: { readonly children: ReactNode; readonly title: string }): JSX.Element {
  const containerRef = useRef<HTMLElement>(null);
  const trackRef = useRef<HTMLSpanElement>(null);
  const hoveredRef = useRef(false);
  const focusedRef = useRef(false);
  const observerRef = useRef<ResizeObserver | undefined>(undefined);

  const stop = useCallback((): void => {
    const container = containerRef.current;
    if (container === null) return;
    delete container.dataset.titleOverflowing;
    container.style.removeProperty("--sidebar-title-marquee-shift");
    container.style.removeProperty("--sidebar-title-marquee-duration");
  }, []);
  const start = useCallback((): void => {
    const container = containerRef.current;
    const track = trackRef.current;
    if (container === null || track === null) return;
    stop();
    if (container.ownerDocument.defaultView?.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true) return;
    const metrics = sidebarTitleMarqueeMetrics(container.clientWidth, track.scrollWidth);
    if (!metrics.overflowing) return;
    container.style.setProperty("--sidebar-title-marquee-shift", `${metrics.shift}px`);
    container.style.setProperty("--sidebar-title-marquee-duration", `calc(var(--motion-sidebar-title-marquee-per-viewport) * ${metrics.viewportCount})`);
    container.dataset.titleOverflowing = "true";
  }, [stop]);
  const stopObserving = useCallback((): void => {
    observerRef.current?.disconnect();
    observerRef.current = undefined;
  }, []);
  const startObserving = useCallback((): void => {
    stopObserving();
    const container = containerRef.current;
    const track = trackRef.current;
    if (container === null || track === null || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => { if (hoveredRef.current || focusedRef.current) start(); });
    observer.observe(container);
    observer.observe(track);
    observerRef.current = observer;
  }, [start, stopObserving]);

  useLayoutEffect(() => { if (hoveredRef.current || focusedRef.current) start(); }, [start, title]);
  useEffect(() => {
    const row = containerRef.current?.closest<HTMLElement>("[data-sidebar-session-row='true']");
    if (row === undefined || row === null) return;
    const activate = (): void => {
      start();
      startObserving();
    };
    const deactivateIfIdle = (): void => {
      if (hoveredRef.current || focusedRef.current) return;
      stopObserving();
      stop();
    };
    const enter = (): void => {
      hoveredRef.current = true;
      activate();
    };
    const leave = (): void => {
      hoveredRef.current = false;
      deactivateIfIdle();
    };
    const focusIn = (): void => {
      focusedRef.current = true;
      activate();
    };
    const focusOut = (event: FocusEvent): void => {
      if (event.relatedTarget instanceof Node && row.contains(event.relatedTarget)) return;
      focusedRef.current = false;
      deactivateIfIdle();
    };
    row.addEventListener("mouseenter", enter);
    row.addEventListener("mouseleave", leave);
    row.addEventListener("focusin", focusIn);
    row.addEventListener("focusout", focusOut);
    if (row.matches(":hover")) enter();
    if (row.contains(row.ownerDocument.activeElement)) focusIn();
    return () => {
      row.removeEventListener("mouseenter", enter);
      row.removeEventListener("mouseleave", leave);
      row.removeEventListener("focusin", focusIn);
      row.removeEventListener("focusout", focusOut);
      hoveredRef.current = false;
      focusedRef.current = false;
      deactivateIfIdle();
    };
  }, [start, startObserving, stop, stopObserving]);
  useEffect(() => () => stopObserving(), [stopObserving]);

  return <strong ref={containerRef} className="sidebar-title-marquee">
    <span className="sidebar-title-marquee__ellipsis">{children}</span>
    <span ref={trackRef} className="sidebar-title-marquee__track" aria-hidden="true">{children}</span>
  </strong>;
}

function sessionStateLabel(state: SessionView["state"], t: Translator): string {
  switch (state) {
    case "running": return t("session.running");
    case "waiting": return t("session.waiting");
    case "retrying": return t("session.running");
    case "error": return t("session.error");
    case "idle": return t("session.idle");
    case "closed": return t("session.closed");
  }
}

function machinePresenceText(presence: MachinePresenceView, t: Translator): string {
  if (presence === "current") return t("machine.current");
  if (presence === "online") return t("machine.online");
  if (presence === "checking") return t("machine.checking");
  if (presence === "identityMismatch") return t("machine.identityMismatch");
  if (presence === "accessDenied") return t("machine.accessDenied");
  return t("machine.offline");
}

export function remoteCachedStatus(session: MachineSessionCacheView, now = Date.now()): SidebarRightStatus | undefined {
  if (session.interactionKind !== undefined) return "awaiting";
  if (session.attentionUnread === true) {
    if (session.attentionKind === "error" && (session.errorExpiresAt === undefined || now < session.errorExpiresAt)) return "error";
    if (session.attentionKind === "awaiting") return "awaiting";
    if (session.attentionKind === "done") return "done";
  }
  if (session.state === "running" || session.state === "retrying") return "running";
  if (session.state === "error" && (session.errorExpiresAt === undefined || now < session.errorExpiresAt)) return "error";
  return undefined;
}

function sidebarTaskPinned(session: { readonly pinned: boolean; readonly archived: boolean; readonly collaborationWorker?: boolean }): boolean {
  return session.pinned && !session.archived && !session.collaborationWorker;
}

export function remoteSessionMatchesSidebarStatus(session: MachineSessionCacheView, status: SidebarLayout["status"]): boolean {
  return matchesTaskListStatus(session, status, "list");
}

function sidebarRightStatusLabel(status: SidebarRightStatus, t: Translator): string {
  switch (status) {
    case "error": return t("session.error");
    case "awaiting": return t("timeline.inputRequired");
    case "running": return t("session.running");
    case "done": return t("timeline.completed");
  }
}

export function visibleSidebarSessionIds(root: HTMLElement | null): readonly string[] {
  if (root === null) return [];
  const rows = sidebarSessionElementsInVisualOrder([...root.querySelectorAll<HTMLElement>(".session-row [data-session-id]:not([data-machine-profile])")]);
  const ids = rows.flatMap((row) => {
    const sessionId = row.dataset.sessionId;
    return sessionId && isRenderedSidebarSessionRow(row) ? [sessionId] : [];
  });
  return [...new Set(ids)];
}

export function sidebarSessionElementsInVisualOrder(rows: readonly HTMLElement[]): readonly HTMLElement[] {
  const cardGroups = new Map<HTMLElement, Array<{ readonly row: HTMLElement; readonly domIndex: number; readonly order: number }>>();
  rows.forEach((row, domIndex) => {
    const group = row.closest<HTMLElement>("[data-sidebar-card-order='row-major']");
    const card = row.closest<HTMLElement>("[data-sidebar-row-order]");
    if (group === null || card === null || !group.contains(card)) return;
    const order = Number.parseInt(card.dataset.sidebarRowOrder ?? "", 10);
    if (!Number.isInteger(order) || order < 0) return;
    const entries = cardGroups.get(group) ?? [];
    entries.push({ row, domIndex, order });
    cardGroups.set(group, entries);
  });
  const emittedGroups = new Set<HTMLElement>();
  const result: HTMLElement[] = [];
  for (const row of rows) {
    const group = row.closest<HTMLElement>("[data-sidebar-card-order='row-major']");
    const groupedRows = group === null ? undefined : cardGroups.get(group);
    if (group === null || groupedRows === undefined) {
      result.push(row);
      continue;
    }
    if (emittedGroups.has(group)) continue;
    emittedGroups.add(group);
    groupedRows
      .sort((left, right) => left.order - right.order || left.domIndex - right.domIndex)
      .forEach(({ row: groupedRow }) => result.push(groupedRow));
  }
  return result;
}

function isRenderedSidebarSessionRow(row: HTMLElement): boolean {
  const ownerWindow = row.ownerDocument.defaultView;
  for (let current: HTMLElement | null = row; current !== null; current = current.parentElement) {
    if (current.hidden || current.getAttribute("aria-hidden") === "true" || current.hasAttribute("inert")) return false;
    const style = ownerWindow?.getComputedStyle(current);
    if (style === undefined) continue;
    if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
    if (style.opacity !== "" && Number(style.opacity) === 0) return false;
  }
  return true;
}

function sameStringSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) return false;
  for (const value of left) if (!right.has(value)) return false;
  return true;
}

function sameScheduleDeletionPreview(left: ScheduleDeletionPreview, right: ScheduleDeletionPreview): boolean {
  return left.inflightCount === right.inflightCount
    && left.generatedSessionIds.length === right.generatedSessionIds.length
    && left.generatedSessionIds.every((sessionId, index) => sessionId === right.generatedSessionIds[index])
    && left.worktreeRemoval.clean === right.worktreeRemoval.clean
    && left.worktreeRemoval.dirty === right.worktreeRemoval.dirty
    && left.worktreeRemoval.unknown === right.worktreeRemoval.unknown;
}

function SidebarRightStatusIndicator({ status, active, t, className }: {
  readonly status: SidebarRightStatus | undefined;
  readonly active: boolean;
  readonly t: Translator;
  readonly className?: string;
}): JSX.Element | null {
  if (status === undefined) return null;
  const label = sidebarRightStatusLabel(status, t);
  return <span
    className={cx("sidebar-right-status", `sidebar-right-status--${status}`, active && "is-active", className)}
    data-sidebar-right-status={status}
    role="img"
    aria-label={label}
    title={label}
  >{status === "running"
      ? <LoaderCircle aria-hidden="true" />
      : <span className="sidebar-right-status__dot" aria-hidden="true" />}
  </span>;
}

function sidebarMonotonicNowMs(): number {
  return globalThis.performance?.now() ?? Date.now();
}

function useReducedMotionPreference(): boolean {
  const [reduced, setReduced] = useState(() => typeof window !== "undefined"
    && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true);
  useEffect(() => {
    const preference = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (preference === undefined) return;
    const sync = (): void => setReduced(preference.matches);
    preference.addEventListener("change", sync);
    sync();
    return () => preference.removeEventListener("change", sync);
  }, []);
  return reduced;
}
