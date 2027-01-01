import { useArtifactDownload } from "./use-artifact-download.js";
import { TaskActivityBanner, useTaskActivityView } from "./TaskActivity.js";
import { taskSourceKey } from "../task-sharing.js";
import { resolveModelSpeed } from "../model-speed.js";
import { McpAppTimelineProvider } from "./McpAppCard.js";
import { DesktopMessageReadAloudProvider } from "./DesktopMessageReadAloud.js";
import { richMediaWorkspacePath, decodeModelSpeed, memorySearchLabels, type SavedMemoryApi } from "@joko/contracts";
import { MemorySearchDialog } from "./MemorySearchDialog.js";
import { ExtensionCardTimelineProvider } from "./ExtensionCard.js";
import { ExtensionMailReaderProvider } from "./ExtensionMailReader.js";
import { useSubscriptionQuotas } from "./use-subscription-quotas.js";
import { isWorkerHistory, selectableTaskModelGroupConfig } from "@joko/contracts";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { JSX } from "react";
import {
  AlertTriangle,
  Bot,
  CalendarClock,
  CircleStop,
  Copy,
  Gauge,
  GitBranch,
  Menu,
  LoaderCircle,
  PanelRight,
  RotateCcw,
  Shield,
  Sparkles,
  UsersRound
} from "lucide-react";
import { appRouteHash, type AppController, type AppRoute } from "../controller.js";
import { modelPreferenceOwnerId } from "../model-picker-preferences.js";
import { writeBackAppDefaultModel } from "../app-default-model-bridge.js";
import { isRoutableConversationModel } from "../model-capabilities.js";
import type { ArtifactReferenceCatalogItemView, AttachmentDraft, NativeNavigationTargetView, BackendView, ComposerDraft, ComposerSelectionQuoteDraft, ErrorView, ExtensionStatusView, ExtensionWidgetView, ExtraDirectoryView, FailedInputIdentity, InteractionView, ModelView, PendingMessageEdit, PermissionMode, QueueControlView, QueueItemView, ResourceView, RuntimeCommandView, SessionResourceView, SessionView, SubagentRunDetailView, SubagentRunView, TargetView, TimelineItemView, UsageTokensView, WorkspaceRewindPreviewView, WorkspaceView } from "../model.js";
import { appendQuoteToComposerDocument, composerDocumentFromEditedEncodedMessage, composerDocumentFromMessage, composerDocumentPlainText, plainTextToComposerDocument } from "../composer-quote-document.js";
import type { RunAction, Translator } from "./types.js";
import { Button, IconButton, Modal, Pill, StatusDot, cx, CheckboxControl } from "./ui.js";
import type { FileSelectionQuoteInsertion } from "../file-selection-quote-insertion.js";
import { Composer, type ComposerHistoryEntry, type ComposerSelectionQuoteInsertion, type PrepareRewindDraft, type RewindDraftContinuation } from "./Composer.js";
import { CompactionStatusIndicator } from "./CompactionStatusIndicator.js";
import { formatTokenCount, resolveDisplayContextWindow } from "./ContextCapacityRing.js";
import { ErrorTailBanner } from "./ErrorTailBanner.js";
import { TaskModelGroupSwitchAction } from "./TaskModelGroupSwitchAction.js";
import { InteractionDialog } from "./InteractionDialog.js";
import { InteractionPromptHost } from "./InteractionPortal.js";
import { InputHandoffPanel } from "./InputHandoffCard.js";
import { MessageDeleteDialog } from "./MessageDeleteDialog.js";
import { workspacePathStyleForRoot } from "./workspace-tree-state.js";
import { MessageForkDialog } from "./MessageForkDialog.js";
import { MessageRewindDialog, type MessageRewindPreviewState } from "./MessageRewindDialog.js";
import { canRestoreRewindFiles, RewindFilePaths } from "./RewindFilePaths.js";
import { ModelPicker } from "./ModelPicker.js";
import type { TaskProviderGroupUsageView } from "../provider-group-task-usage.js";
import { PermissionSelector } from "./PermissionSelector.js";
import { PinnedPlanPanel } from "./PinnedPlanPanel.js";
import { RetryStatusIndicator } from "./RetryStatusIndicator.js";
import { SessionRunningStatusBar } from "./SessionRunningStatusBar.js";
import { PartnerWorkingStatus } from "./PartnerWorkingStatus.js";
import { SessionScheduleNotice } from "./SessionScheduleNotice.js";
import { PersonalDevelopmentReportActions, mergePersonalDevelopmentReports, usePersonalDevelopmentReports } from "./PersonalDevelopmentReport.js";
import { activeBackgroundTaskIds } from "./running-status.js";
import { collectTimelineSubagentRuns, timelineSubagentDetailResponseIsCurrent } from "./subagent-inline-card.js";
import { RecoveryActionSingleFlight, executableRecoveryActions, nextPermissionMode, recoverySettingsHash, waitForRecoveryDelay, type ExecutableRecoveryAction, type RecoveryActionContext } from "./coding-ui-behavior.js";
import { SessionScopedRequestGuard, type SessionScopedRequest } from "./compact-request-behavior.js";
import { hasContextToCompact, resolveActiveCompaction } from "./compaction-status-behavior.js";
import { hasPendingComposerQueueItems, pauseQueueThenAbort, pauseQueueThenAbortRetry, resolveComposerAttachmentPolicy } from "./composer-behavior.js";
import { ErrorTailLocalProjectionStore, explicitErrorAttentionCursor, findFailedInputUsageLimit, hasErrorTailQueueContinuation, latestFailedOwnerInput, resolveErrorTail } from "./error-tail-behavior.js";
import { hidesFromTimelineHistory, resolveActiveRetry, resolveRetryEscapeIntent, resolveRetryStopAction, type RetryEscapeInput, type RetryEscapeTarget } from "./retry-status-behavior.js";
import { projectRuntimeRecoveryTimeline } from "../runtime-recovery.js";
import { timelineHistoryOwnerKey } from "../timeline-history-cache.js";
import { createMessageComposerMention, messageForkBlocked, resolveHistoryForkMessage, resolveMessageDeleteTarget, resolveMessageForkTarget, wholeMessageComposerReference } from "./message-actions.js";
import { mergeTimelineWindows } from "./timeline-behavior.js";
import { restoreMessageAttachmentDrafts, sameMessageAttachments } from "./message-attachment-roundtrip.js";
import { canEditVisibleUserMessage, changeSetForMessageRound, historyRewindSourceGeneration, lastVisibleUserMessage, sameNativeNavigationTarget, messageDialogueRewindTarget, messageRoundRunId, sessionCapabilitySupportsTarget } from "./message-rewind-behavior.js";
import { reconcileShareSelection, shareableTimelineMessages, toggleShareMessageSelection } from "./share-selection-behavior.js";
import { MAXIMUM_RENDERED_SHARE_MESSAGES } from "./share-rendered-message-image.js";
import { ShareSelectionBar } from "./ShareSelectionBar.js";
import { Timeline, type InlinePlanVisibility } from "./Timeline.js";
import { NativeTaskFileActionsProvider } from "./NativeFileCopyMenu.js";
import { authenticatedConnectionKey } from "../connection-owner.js";
import { resourceKindsForBackend } from "../resource-capabilities.js";
import { useAppShortcut } from "../use-app-shortcut.js";
import { currentGamepadTaskRoot, useGamepadActions } from "../gamepad-actions.js";
import { collectConversationMarkdown, ConversationMarkdownError } from "../conversation-markdown.js";
import { writeClipboardText } from "../clipboard-action.js";
import { modelSourceAccess } from "../model-source-access.js";
import { randomUuid } from "../web-crypto.js";
import { normalizePendingSideChatDraft } from "../local-state.js";
import { recoverSideChatDraft } from "../side-chat-draft-recovery.js";
import { HistoryRewindUnchangedError } from "../gateway.js";
import type { MessageHistoryForkTarget, PendingHistoryRewind, PendingMessageFork, PendingSideChatDraft } from "../model.js";
import { currentHistoryForkTarget, messageHistoryForkRoutes } from "../message-history-fork.js";
import { requireStartedSkillLearningRun } from "../skill-learning-command.js";
import { portableSessionExportSupported } from "../portable-session-ui.js";
import { SessionWorktreeStorage } from "./SessionWorktreeStorage.js";
import type { SessionProjectNavigationPlacement } from "../session-project-navigation.js";
import { sanitizeExtensionStatusText } from "../extension-ui-presentation.js";
import {
  providerAccountUsageResetAt,
  stageUsageLimitScheduleIntent,
  usageLimitRecoveryHint,
  type FailedInputModel,
  type FailedInputModelRead,
  type UsageLimitRecoveryHint
} from "../usage-limit-recovery.js";
import { TaskShortcutMenu } from "./TaskShortcutMenu.js";
import { TaskLiveScreens } from "./TaskLiveScreens.js";
import { ExtensionComposerLayer, ExtensionControlPrompt, ExtensionHostUiScope, ExtensionHostUiSlot, ExtensionWorkspaceMenu } from "./ExtensionHostUi.js";
import { SessionHeaderActionsMenu } from "./SessionHeaderActionsMenu.js";
import { SessionPullRequestAssociations } from "./SessionPullRequestAssociations.js";
import { PartnerConversationHeader } from "./PartnerConversationHeader.js";
import { PartnerConversationProvider, usePartnerConversation } from "./PartnerConversation.js";
import { TaskTagDots } from "./TaskTags.js";
import { codeHostDisplayBranch } from "./CodeHostPullRequestSummary.js";
import { openCodeHostPullRequestExternal } from "../code-host-pull-request.js";
import {
  advertisedPermissionModes,
  permissionChangeSupported,
  planModeSupported
} from "./backend-control-capabilities.js";
import { sessionDerivationOriginRoute } from "./session-derivation-origin.js";
import { CollaborationGoalPanel } from "./CollaborationGoalPanel.js";
import { findTrustedPairedProfile, verifyWorkerDispatch, type ReplyAccessBlockKind, type WorkerDispatchApi } from "@joko/contracts";
import { deviceControlRelation } from "./DeviceControlSettings.js";
import { PairedWorkerOriginMark } from "./PairedWorkerOriginMark.js";
import { PortableReplacementCleanupNotice } from "./PortableReplacementCleanupNotice.js";
import {
  ObjectiveIndicator,
  objectiveDialogOwnerFence,
  objectiveDialogRequestMatchesOwner,
  type ObjectiveDialogHandoffRequest,
  type ObjectiveDialogRequest
} from "./ObjectiveIndicator.js";
import { objectiveSessionAccess } from "../objective-access.js";
import { TaskSharingSettings } from "./TaskSharingSettings.js";
import { TaskSettingsLinkProvider } from "./TaskSettingsLink.js";

// First-stage contracts do not expose a durable dismissal mutation. Keep this bounded and
// client-local so route switches/remounts are stable without pretending to persist remotely.
const errorTailLocalProjection = new ErrorTailLocalProjectionStore();

interface CompactRequestFeedback {
  readonly sessionId: string;
  readonly epoch: number;
  readonly phase: "busy" | "compacted" | "noop" | "failure";
}

interface ActiveShareSelection {
  readonly sessionId: string;
  readonly selectedIds: ReadonlySet<string>;
  readonly anchorId?: string;
}

interface ActiveMessageRewind extends MessageRewindPreviewState {
  readonly requestId: number;
  readonly sessionId: string;
  readonly itemId: string;
  readonly sourceMessageId: string;
  readonly sourceEventId: string;
  readonly completionCursor?: bigint;
  readonly target: NativeNavigationTargetView | { readonly kind: "history"; readonly sourceGeneration: bigint;
    readonly receipts: NonNullable<AppController["historyRewindReceipts"]>; readonly record: PendingHistoryRewind;
    readonly inSnapshot: boolean };
  readonly generation: bigint;
  readonly navigate: AppController["navigateSessionBranch"];
  readonly executeWorkspaceRewind: AppController["executeWorkspaceRewind"];
  readonly ownsFilePreview?: () => boolean;
  readonly fileSource?: { readonly workspaceId: string; readonly runId: string };
  readonly isCurrent: () => boolean;
}

type RewindRecoveryStatus = "reading" | "ready" | "pending" | "blocked" | "rejected";

async function settleHistoryRewind(navigate: AppController["navigateSessionBranch"], record: PendingHistoryRewind,
  checkOnly: boolean): Promise<"ready" | "rejected"> {
  try {
    await navigate(record.sessionId, undefined, {
      expectedGeneration: BigInt(record.generation),
      sourceMessage: { messageId: record.messageId, eventId: record.eventId },
      historyRewind: { operationId: record.operationId, checkOnly, binding: { backendId: record.backendId, targetId: record.targetId },
        ...(record.historyFileRestore ? { historyFileRestore: record.historyFileRestore } : {}) }
    });
    return "ready";
  } catch (error) {
    if (error instanceof HistoryRewindUnchangedError && error.operationId === record.operationId) return "rejected";
    throw error;
  }
}

interface ConversationCopyFeedback {
  readonly sessionId: string;
  readonly ownerEpoch: number;
  readonly documentEpoch: number;
  readonly phase: "busy" | "copied" | "empty" | "read-failed" | "pagination" | "too-large" | "clipboard-failed";
}

interface ActiveMessageDelete {
  readonly sessionId: string;
  readonly messageId: string;
  readonly eventId: string;
  readonly item: TimelineItemView;
  readonly isCurrent: () => boolean;
  readonly dispatch: () => Promise<void>;
  readonly busy: boolean;
  readonly error?: string;
}

interface ActiveMessageFork {
  readonly sessionId: string;
  readonly itemId: string;
  readonly messageId: string;
  readonly eventId: string;
  readonly nativeEntryId?: string;
  readonly historyAvailable: boolean;
  readonly retainedGeneration: boolean;
  readonly isCurrent: () => boolean;
  readonly readingReceipt: boolean;
  readonly original?: PendingMessageFork;
}

export interface MessageForkCompletion {
  readonly sessionId: string;
  readonly sourceMessageId: string;
  readonly sourceEventId: string;
  readonly isCurrent: () => boolean;
}

export type SessionPanePresentation = "standard" | "filesRail";

export function SessionPane(props: Parameters<typeof SessionPaneContent>[0]): JSX.Element {
  const conversation = usePartnerConversation();
  const content = <SessionPaneContent {...props} reviewReadOnly={props.reviewReadOnly || isWorkerHistory(props.session)} />;
  if (conversation?.sessionId === props.session.id) return content;
  const route = props.controller.state.route;
  return <PartnerConversationProvider controller={props.controller} session={props.session}
    active={route?.kind === "session" && route.sessionId === props.session.id} t={props.t}>
    {content}
  </PartnerConversationProvider>;
}

function SessionPaneContent({ controller, session, target, backend, reviewReadOnly = false, presentation = "standard", composerAutoFocus = true, allowSplitMessageDelete = false, onSplitMessageForkOpened, models, timeline, timelineUnloadedGapBefore, timelineHasEarlier, timelineHistoryLoading, timelineHistoryError, onLoadEarlierTimeline, timelineFocusRequest, latestNavigation, extensionWidgets, extensionStatuses, queue, queueControl, workspace, extraDirectories, resources, commandRefreshSignal, interaction, remainingInteractions, navigationOpen, inspectorOpen, inspectorAvailable = true, selectionQuoteInsertion, onSelectionQuoteInsertionApplied, attachmentInsertion, objectiveDialogHandoff, onObjectiveDialogHandoffHandled, t, runAction, onOpenNavigation, onOpenInspector, onOpenSubagent, onOpenTurnReview, onRename, onManageTaskTags = () => undefined, onPin, onArchive, onPrefetchRemoval, onDelete, onMoveSessionProject, onCopyToAnotherNode, onOpenProjectSettings, movingSessionProject = false, onCopyTaskLink, onExportPortableSession, onSplitSession, onSideChatOpened, onOpenSessionWindow, onProductFeedback }: {
  readonly controller: AppController;
  readonly session: SessionView;
  readonly target?: TargetView;
  readonly backend?: BackendView;
  readonly reviewReadOnly?: boolean;
  readonly presentation?: SessionPanePresentation;
  readonly composerAutoFocus?: boolean;
  readonly allowSplitMessageDelete?: boolean;
  readonly onSplitMessageForkOpened?: (completion: MessageForkCompletion) => void;
  readonly models: readonly ModelView[];
  readonly timeline: readonly TimelineItemView[];
  readonly timelineUnloadedGapBefore?: string;
  readonly timelineHasEarlier: boolean;
  readonly timelineHistoryLoading: boolean;
  readonly timelineHistoryError?: string;
  readonly onLoadEarlierTimeline: () => Promise<void>;
  readonly timelineFocusRequest?: { readonly itemId: string; readonly requestId: number };
  readonly latestNavigation?: number;
  readonly extensionWidgets: readonly ExtensionWidgetView[];
  readonly extensionStatuses: readonly ExtensionStatusView[];
  readonly queue: readonly QueueItemView[];
  readonly queueControl?: QueueControlView;
  readonly workspace?: WorkspaceView;
  readonly extraDirectories: readonly ExtraDirectoryView[];
  readonly resources: readonly ResourceView[];
  readonly commandRefreshSignal: readonly RuntimeCommandView[];
  readonly interaction?: InteractionView;
  readonly remainingInteractions: number;
  readonly navigationOpen: boolean;
  readonly inspectorOpen: boolean;
  readonly inspectorAvailable?: boolean;
  readonly selectionQuoteInsertion?: FileSelectionQuoteInsertion;
  readonly onSelectionQuoteInsertionApplied?: (insertion: FileSelectionQuoteInsertion) => void;
  readonly attachmentInsertion?: import("../file-attachment-insertion.js").FileAttachmentInsertion;
  readonly objectiveDialogHandoff?: ObjectiveDialogHandoffRequest;
  readonly onObjectiveDialogHandoffHandled?: (requestId: string) => void;
  readonly t: Translator;
  readonly runAction: RunAction;
  readonly onOpenNavigation: () => void;
  readonly onOpenInspector: () => void;
  readonly onOpenSubagent?: (runId: string) => void;
  readonly onOpenTurnReview?: (changeSetId: string, selectedPath?: string) => void;
  readonly onRename: () => void;
  readonly onManageTaskTags?: () => void;
  readonly onPin?: () => void;
  readonly onArchive: () => void;
  readonly onPrefetchRemoval?: () => void;
  readonly onDelete: () => void;
  readonly onMoveSessionProject?: (placement: SessionProjectNavigationPlacement) => void;
  readonly onCopyToAnotherNode?: () => void;
  readonly onOpenProjectSettings?: (projectId: string) => void;
  readonly movingSessionProject?: boolean;
  readonly onCopyTaskLink?: () => void;
  readonly onExportPortableSession?: () => void;
  readonly onSplitSession?: (side: "right" | "bottom") => void;
  readonly onSideChatOpened?: (sourceSessionId: string, sessionId: string) => void;
  readonly onOpenSessionWindow?: () => void;
  readonly onProductFeedback?: () => void;
}): JSX.Element {
  const guest = controller.state.sessionAccess?.role === "guest";
  const localTimelineFocusIdRef = useRef(0);
  const [localTimelineFocusRequest, setLocalTimelineFocusRequest] = useState<{ readonly itemId: string; readonly requestId: number }>();
  useEffect(() => {
    setLocalTimelineFocusRequest(undefined);
  }, [timelineFocusRequest, session.id, session.generation]);
  const requestLocalTimelineMessageFocus = useCallback((itemId: string) => {
    if (!itemId) return;
    const nextId = Math.max(timelineFocusRequest?.requestId ?? 0, localTimelineFocusIdRef.current) + 1;
    localTimelineFocusIdRef.current = nextId;
    setLocalTimelineFocusRequest({ itemId, requestId: nextId });
  }, [timelineFocusRequest?.requestId]);
  useTaskActivityView(guest ? undefined : session.id);
  const providerGroupOwnerKey = JSON.stringify([controller.state.activeProfile?.serverId, controller.state.activeProfile?.id,
    controller.state.connectionGeneration, session.id, session.generation.toString(), session.backendId, session.model?.providerId, session.model?.modelId]);
  const providerGroupOwnerRef = useRef(providerGroupOwnerKey);
  providerGroupOwnerRef.current = providerGroupOwnerKey;
  const providerGroupReadRef = useRef<AbortController | undefined>(undefined);
  const [providerGroupRead, setProviderGroupRead] = useState<{ readonly key: string; readonly value?: TaskProviderGroupUsageView }>();
  const refreshTaskProviderGroupUsage = useCallback(async () => {
    providerGroupReadRef.current?.abort();
    const read = new AbortController(); providerGroupReadRef.current = read;
    if (guest || reviewReadOnly || !controller.readTaskProviderGroupUsage) return;
    try {
      const value = await controller.readTaskProviderGroupUsage(session.id, session.generation, read.signal);
      if (!read.signal.aborted && providerGroupOwnerRef.current === providerGroupOwnerKey) setProviderGroupRead({ key: providerGroupOwnerKey, ...(value ? { value } : {}) });
    } catch {
      if (!read.signal.aborted && providerGroupOwnerRef.current === providerGroupOwnerKey) setProviderGroupRead({ key: providerGroupOwnerKey });
    }
  }, [controller.readTaskProviderGroupUsage, providerGroupOwnerKey, session.id, session.generation, guest, reviewReadOnly]);
  useEffect(() => {
    void refreshTaskProviderGroupUsage();
    return () => providerGroupReadRef.current?.abort();
  }, [refreshTaskProviderGroupUsage]);
  const providerGroupUsage = providerGroupRead?.key === providerGroupOwnerKey ? providerGroupRead.value : undefined;
  const exportDownload = useArtifactDownload(session.id, controller.exportSession);
  const partnerConversation = usePartnerConversation();
  const partnerRuntimeLocked = partnerConversation?.kind !== "task";
  const immutableRuntime = session.worktree?.checkoutPending === true
    || session.derivationOrigin?.sideChat === true && session.worktree === undefined;
  const nativeRuntimeLocked = partnerRuntimeLocked || immutableRuntime;
  const timelineResourceOwnerKey = useMemo(() => randomUuid(), [controller.getArtifactUrl, controller.releaseArtifactUrl, controller.state.activeProfile?.serverId, controller.state.activeProfile?.id, session.id, workspace?.id]);
  const timelineResourceOwnerRef = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    timelineResourceOwnerRef.current = timelineResourceOwnerKey;
    return () => { timelineResourceOwnerRef.current = undefined; };
  }, [timelineResourceOwnerKey]);
  const [permissionToConfirm, setPermissionToConfirm] = useState<PermissionMode>();
  const [rewindPreview, setRewindPreview] = useState<WorkspaceRewindPreviewView & { readonly workspaceId: string; readonly execute: AppController["executeWorkspaceRewind"]; readonly isCurrent: () => boolean }>();
  const [dialogueOnlyRewind, setDialogueOnlyRewind] = useState(false);
  const [followLatestSignal, setFollowLatestSignal] = useState(0);
  useLayoutEffect(() => {
    if (latestNavigation !== undefined) setFollowLatestSignal(value => value + 1);
  }, [latestNavigation]);
  const [composerFocusRequest, setComposerFocusRequest] = useState<() => boolean>();
  const [liveCommands, setLiveCommands] = useState<readonly RuntimeCommandView[]>([]);
  const [liveResourceCatalog, setLiveResourceCatalog] = useState<{
    readonly owner: object;
    readonly resources: readonly SessionResourceView[];
  }>();
  const [liveArtifactCatalog, setLiveArtifactCatalog] = useState<{
    readonly owner: object;
    readonly artifacts: readonly ArtifactReferenceCatalogItemView[];
  }>();
  const [errorTailRevision, setErrorTailRevision] = useState(0);
  const [bottomInset, setBottomInset] = useState(0);
  const [composerMessageMentionInsertion, setComposerMessageMentionInsertion] = useState<{ readonly id: number; readonly sessionId: string; readonly mention: NonNullable<ReturnType<typeof createMessageComposerMention>>; readonly inline?: ReturnType<typeof wholeMessageComposerReference> }>();
  const [composerSelectionQuoteInsertion, setComposerSelectionQuoteInsertion] = useState<ComposerSelectionQuoteInsertion>();
  const [sideChatRecovery, setSideChatRecovery] = useState<{ readonly record: PendingSideChatDraft; readonly state: "pending" | "working" | "failed" | "existing"; readonly error?: string; readonly canStartAgain?: boolean }>();
  const [sideChatRecoveryLoadError, setSideChatRecoveryLoadError] = useState<string>();
  const [sideChatRecoveryReload, setSideChatRecoveryReload] = useState(0);
  const [composerAttachmentInsertion, setComposerAttachmentInsertion] = useState<import("../file-attachment-insertion.js").FileAttachmentInsertion>();
  const [pendingMessageEdit, setPendingMessageEdit] = useState<{ readonly owner: string; readonly edit: PendingMessageEdit }>();
  const [rewindDraftContinuation, setRewindDraftContinuation] = useState<RewindDraftContinuation>();
  const rewindDraftContinuationOwnerRef = useRef<object | undefined>(undefined);
  const [shareSelection, setShareSelection] = useState<ActiveShareSelection>();
  const [messageRewind, setMessageRewind] = useState<ActiveMessageRewind>();
  const [messageDelete, setMessageDeleteState] = useState<ActiveMessageDelete>();
  const [messageActionResetSignal, setMessageActionResetSignal] = useState(0);
  const [messageFork, setMessageFork] = useState<ActiveMessageFork>();
  const [forkingMessageId, setForkingMessageId] = useState<string>();
  const messageForkActionRef = useRef<object | undefined>(undefined);
  const [backgroundStopping, setBackgroundStopping] = useState(false);
  const [backgroundStopError, setBackgroundStopError] = useState<string>();
  const [collaborationOpen, setCollaborationOpen] = useState(false);
  const [sharingOpen, setSharingOpen] = useState(false);
  const [memorySearch, setMemorySearch] = useState<{ owner: string; api: SavedMemoryApi }>();
  const [modelRuntimeControl, setModelRuntimeControl] = useState<{
    readonly sessionId: string; readonly ownerKey: string; readonly control: import("@joko/contracts").TaskShareRuntimeControl;
  }>();
  const showRuntimeControl = useCallback((control: import("@joko/contracts").TaskShareRuntimeControl) => {
    setModelRuntimeControl(previous => previous?.ownerKey === providerGroupOwnerKey
      && previous.control.generation > control.generation
      ? previous : { sessionId: session.id, ownerKey: providerGroupOwnerKey, control });
  }, [providerGroupOwnerKey, session.id]);
  const [withdrawingModelSwitch, setWithdrawingModelSwitch] = useState<string>();
  const [taskModelGroupCatalog, setTaskModelGroupCatalog] = useState<{
    readonly ownerKey: string; readonly runtimeGeneration: bigint; readonly config: import("@joko/contracts").TaskModelGroupConfig;
    readonly quotas: readonly import("@joko/contracts").TaskModelGroupQuota[];
  }>();
  useEffect(() => {
    if (guest || !controller.getSessionRuntimeControl) return;
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async (): Promise<void> => {
      try {
        const control = await controller.getSessionRuntimeControl!(session.id);
        if (!current || providerGroupOwnerRef.current !== providerGroupOwnerKey) return;
        showRuntimeControl(control);
        if (control.pending) timer = setTimeout(() => { void read(); }, 2_000);
      } catch { /* The current Session snapshot remains authoritative when a read fails. */ }
    };
    void read();
    return () => { current = false; if (timer) clearTimeout(timer); };
  }, [providerGroupOwnerKey, session.id, session.generation, session.backendId, session.activeRunId, guest,
    modelRuntimeControl?.control.pendingGeneration, controller.getSessionRuntimeControl, showRuntimeControl]);
  const [objectiveDialogRequest, setObjectiveDialogRequest] = useState<(ObjectiveDialogRequest & { readonly handoffId?: string })>();
  const objectiveDialogRequestIdRef = useRef(0);
  const collaborationButtonRef = useRef<HTMLButtonElement>(null);
  const [timelineSubagentRuns, setTimelineSubagentRuns] = useState<{
    readonly sessionId: string;
    readonly runs: ReadonlyMap<string, SubagentRunView>;
    readonly details: ReadonlyMap<string, SubagentRunDetailView>;
  }>();
  const [errorTailActionFailure, setErrorTailActionFailure] = useState<{ readonly localKey: string; readonly message: string }>();
  const [compactConfirmation, setCompactConfirmationState] = useState<{
    readonly request: SessionScopedRequest;
    readonly generation: bigint;
    readonly usage?: { readonly usedTokens: number; readonly contextWindow: number; readonly percent: number };
  }>();
  const [compactFeedback, setCompactFeedback] = useState<CompactRequestFeedback>();
  const [conversationCopyFeedback, setConversationCopyFeedback] = useState<ConversationCopyFeedback>();
  const [statisticsUsage, setStatisticsUsage] = useState<{
    readonly sessionId: string;
    readonly usage?: UsageTokensView;
  }>();
  const [inlinePlanVisibilityState, setInlinePlanVisibilityState] = useState<{
    readonly sessionId: string;
    readonly value: InlinePlanVisibility | null;
  }>({ sessionId: session.id, value: null });
  const [, setStopRevision] = useState(0);
  const [, setCompactRevision] = useState(0);
  const controllerRef = useRef(controller);
  controllerRef.current = controller;
  const activeSessionIdRef = useRef(session.id);
  activeSessionIdRef.current = session.id;
  const resolveTaskSender = useCallback((senderId: string) => {
    const owner = controllerRef.current.state;
    const sender = owner.snapshot.sessions.find(candidate => candidate.id === senderId && !candidate.hidden && candidate.state !== "closed");
    if (!sender || senderId === session.id || !owner.ready || owner.sessionAccess?.role === "guest" || owner.taskSource?.kind === "joined") return;
    return () => {
      const current = controllerRef.current;
      const state = current.state;
      if (activeSessionIdRef.current !== session.id || state.navigationRevision !== owner.navigationRevision
        || state.connectionGeneration !== owner.connectionGeneration || state.activeProfile?.id !== owner.activeProfile?.id
        || state.activeProfile?.serverId !== owner.activeProfile?.serverId || !state.ready
        || state.sessionAccess?.role === "guest" || state.taskSource?.kind === "joined"
        || !state.snapshot.sessions.some(candidate => candidate.id === session.id && candidate.generation === session.generation)
        || !state.snapshot.sessions.some(candidate => candidate.id === senderId && candidate.generation === sender.generation
          && !candidate.hidden && candidate.state !== "closed")) return;
      current.navigate({ kind: "session", sessionId: senderId });
    };
  }, [session.id, session.generation, controller.state.snapshot.sessions, controller.state.navigationRevision,
    controller.state.ready, controller.state.connectionGeneration, controller.state.sessionAccess, controller.state.taskSource]);
  const collaborationOwnerKey = JSON.stringify([
    controller.state.activeProfile?.serverId,
    controller.state.activeProfile?.id,
    controller.state.connectionState,
    session.id,
    session.generation.toString(10)
  ]);
  useEffect(() => setCollaborationOpen(false), [collaborationOwnerKey]);
  const dispatchReader = controller.listWorkerDispatches;
  const activeDeviceId = controller.state.activeProfile?.deviceId;
  const activeDevice = activeDeviceId ? controller.state.snapshot.devices.find(device => device.id === activeDeviceId) : undefined;
  const canRecoverReplyAccess = Boolean(activeDevice && !activeDevice.revoked && (activeDevice.kind === "desktop" || activeDevice.kind === "service"));
  const workerDispatch: WorkerDispatchApi | undefined = !guest && !reviewReadOnly && !session.archived && !session.pairedWorkerOrigin
    && controller.state.connectionState === "connected" && dispatchReader ? {
      ownerKey: JSON.stringify([collaborationOwnerKey, controller.state.connectionGeneration]),
      dispatches: (runs, signal) => dispatchReader(session.id, session.generation, runs, signal),
      resolveDispatch: async (receipt, signal) => {
        await verifyWorkerDispatch((runs, request) => dispatchReader(session.id, session.generation, runs, request), receipt, signal);
        signal.throwIfAborted();
        if (!receipt.deviceId) return { sessionId: receipt.workerSessionId };
        const tree = await controller.getCollaborationGoal(receipt.goalId, session.id, signal);
        signal.throwIfAborted();
        const worker = tree.pairedWorkers?.find(row => row.id === receipt.workerId && row.deviceId === receipt.deviceId
          && row.sessionId === receipt.workerSessionId && row.state === "ready" && row.executionDeviceReachable !== undefined);
        if (!worker || tree.goal.leadSessionId !== session.id || tree.goal.sessionGeneration !== session.generation) {
          throw new Error("The paired Worker is unavailable.");
        }
        const trustedProfile = worker.executionDeviceReachable === true
          ? findTrustedPairedProfile(controllerRef.current.state.profiles, worker.serverId, controllerRef.current.state.activeProfile?.serverId)
          : undefined;
        return {
          deviceName: worker.deviceName,
          role: worker.role,
          reachable: !!worker.executionDeviceReachable,
          ...(trustedProfile ? { jump: { profileId: trustedProfile.id, serverId: trustedProfile.serverId, sessionId: worker.sessionId } } : {}),
        };
      },
      openPaired: async (jump, signal) => {
        const current = controllerRef.current;
        const leadConnectionGeneration = controller.state.connectionGeneration;
        const leadServerId = controller.state.activeProfile?.serverId;
        const isCurrentLead = (): boolean => {
          const latest = controllerRef.current;
          return !signal.aborted
            && latest.state.connectionGeneration === leadConnectionGeneration
            && latest.state.connectionState === "connected"
            && latest.state.sessionAccess?.role !== "guest"
            && activeSessionIdRef.current === session.id
            && sessionRouteIsCurrent(latest.state.route, session.id)
            && latest.state.snapshot.sessions.some(item => item.id === session.id && item.generation === session.generation);
        };
        if (!isCurrentLead()) throw new Error("The Lead task changed before navigation.");
        const matched = findTrustedPairedProfile(current.state.profiles, jump.serverId, leadServerId);
        if (!matched || matched.id !== jump.profileId) throw new Error("The paired execution machine is unavailable.");
        await current.openMachineSession(matched.id, jump.sessionId, {
          serverId: matched.serverId,
          openAtLatest: true,
          isCurrent: isCurrentLead,
        });
      },
      ...(activeDeviceId ? {
        replyAccess: {
          canRecover: canRecoverReplyAccess,
          currentBlock: (peerDeviceId: string): ReplyAccessBlockKind | null | undefined => {
            const current = controllerRef.current.state;
            const self = current.snapshot.devices.find(device => device.id === activeDeviceId);
            if (!self || self.revoked) return undefined;
            if (!self.remoteControlEnabled) return "remote-control";
            const reverse = deviceControlRelation(current.snapshot.deviceControlRelations, peerDeviceId, activeDeviceId);
            return reverse.inboundAllowed ? null : "controller-revoked";
          },
          deviceName: (peerDeviceId: string): string | undefined =>
            controllerRef.current.state.snapshot.devices.find(device => device.id === peerDeviceId)?.name,
          allowRemoteControl: async () => {
            const current = controllerRef.current;
            if (current.state.connectionGeneration !== controller.state.connectionGeneration
              || current.state.connectionState !== "connected"
              || current.state.activeProfile?.deviceId !== activeDeviceId) {
              throw new Error("Connection changed.");
            }
            await current.setDeviceRemoteControlEnabled(true);
          },
          restoreController: async (peerDeviceId: string) => {
            const current = controllerRef.current;
            if (current.state.connectionGeneration !== controller.state.connectionGeneration
              || current.state.connectionState !== "connected"
              || current.state.activeProfile?.deviceId !== activeDeviceId) {
              throw new Error("Connection changed.");
            }
            await current.setDeviceControllerAllowed(peerDeviceId, true);
          },
        },
      } : {}),
    } : undefined;
  const timelineSubagentEpochRef = useRef(0);
  const stoppingRunIdsRef = useRef(new Set<string>());
  const gamepadSettingFlightsRef = useRef(new Set<string>());
  const conversationCopyFlightRef = useRef<{ readonly ownerEpoch: number; readonly sourceSessionId: string; readonly abort: AbortController } | undefined>(undefined);
  const conversationCopyOwnerEpochRef = useRef(0);
  useLayoutEffect(() => {
    conversationCopyOwnerEpochRef.current += 1;
    conversationCopyFlightRef.current?.abort.abort();
    setConversationCopyFeedback(undefined);
  }, [timelineResourceOwnerKey, session.generation, controller.state.connectionState, controller.state.snapshot.generation,
    controller.state.navigationRevision, controller.state.activeProfile?.id, controller.state.activeProfile?.serverId]);
  const recoveryFlightsRef = useRef(new RecoveryActionSingleFlight());
  const recoveryWaitAbortsRef = useRef(new Map<string, AbortController>());
  const compactGuardRef = useRef(new SessionScopedRequestGuard());
  const paneRef = useRef<HTMLElement>(null);
  const timelineRootRef = useRef<HTMLDivElement | null>(null);
  const bindTimelineRoot = useCallback((root: HTMLDivElement | null): void => {
    timelineRootRef.current = root;
  }, []);
  const getTimelineRoot = useCallback((): HTMLDivElement | null => timelineRootRef.current, []);
  const paneDocumentEpochRef = useRef(0);
  const [artifactCatalogDocumentOwner, setArtifactCatalogDocumentOwner] = useState<{
    readonly document: Document;
    readonly epoch: number;
  }>();
  const rewindEpochRef = useRef(0);
  const derivedTaskActionRef = useRef<object | undefined>(undefined);
  const rewindDocumentRef = useRef<{ document: Document; remove: () => void } | undefined>(undefined);
  useLayoutEffect(() => {
    const document = paneRef.current?.ownerDocument;
    if (document === rewindDocumentRef.current?.document) return;
    rewindDocumentRef.current?.remove();
    rewindEpochRef.current += 1;
    conversationCopyFlightRef.current?.abort.abort();
    conversationCopyFlightRef.current = undefined;
    setConversationCopyFeedback(undefined);
    setMessageRewind(undefined);
    setRewindPreview(undefined);
    paneDocumentEpochRef.current += 1;
    if (document === undefined) {
      rewindDocumentRef.current = undefined;
      setArtifactCatalogDocumentOwner(undefined);
      return;
    }
    setArtifactCatalogDocumentOwner({ document, epoch: paneDocumentEpochRef.current });
    const retire = () => {
      rewindEpochRef.current += 1;
      rewindDraftContinuationOwnerRef.current = undefined;
      setRewindDraftContinuation(undefined);
      conversationCopyFlightRef.current?.abort.abort();
      conversationCopyFlightRef.current = undefined;
      setConversationCopyFeedback(undefined);
      paneDocumentEpochRef.current += 1;
      setMessageRewind(undefined);
      setRewindPreview(undefined);
      setArtifactCatalogDocumentOwner(undefined);
    };
    const restore = () => {
      paneDocumentEpochRef.current += 1;
      setArtifactCatalogDocumentOwner({ document, epoch: paneDocumentEpochRef.current });
    };
    document.defaultView?.addEventListener("pagehide", retire);
    document.defaultView?.addEventListener("pageshow", restore);
    rewindDocumentRef.current = { document, remove: () => {
      document.defaultView?.removeEventListener("pagehide", retire);
      document.defaultView?.removeEventListener("pageshow", restore);
    } };
  });
  useLayoutEffect(() => {
    rewindEpochRef.current += 1;
    setMessageRewind(undefined);
    setRewindPreview(undefined);
  }, [session.id, session.generation, workspace?.id, controller.navigateSessionBranch, controller.state.navigationRevision, controller.state.connectionGeneration]);
  useLayoutEffect(() => () => {
    rewindEpochRef.current += 1;
    conversationCopyFlightRef.current?.abort.abort();
    conversationCopyFlightRef.current = undefined;
    rewindDocumentRef.current?.remove();
  }, []);
  useLayoutEffect(() => {
    rewindDraftContinuationOwnerRef.current = undefined;
    setRewindDraftContinuation(undefined);
  }, [session.id, controller.navigateSessionBranch, controller.state.navigationRevision, controller.state.connectionGeneration]);
  const captureTaskActionSource = (
    matchesRoute: (route: AppRoute) => boolean = (route) => sessionRouteIsCurrent(route, session.id),
    scope: "runtime" | "task" = "runtime"
  ): (() => boolean) => {
    const sourceState = controllerRef.current.state;
    const sourceProfileId = sourceState.activeProfile?.id;
    const sourceServerId = sourceState.activeProfile?.serverId;
    const sourceOrigin = sourceState.activeProfile?.origin;
    const sourceConnectionGeneration = sourceState.connectionGeneration;
    const sourceSnapshotGeneration = sourceState.snapshot.generation;
    const sourceNavigationRevision = sourceState.navigationRevision;
    const sourceSessionId = session.id;
    const sourceSessionGeneration = session.generation;
    const sourceEpoch = rewindEpochRef.current;
    const documentEpoch = paneDocumentEpochRef.current;
    const sourceResourceOwner = timelineResourceOwnerRef.current;
    return () => {
      const current = controllerRef.current.state;
      const epochIsCurrent = scope === "task" ? paneDocumentEpochRef.current === documentEpoch
        : rewindEpochRef.current === sourceEpoch
          && current.snapshot.sessions.find((candidate) => candidate.id === sourceSessionId)?.generation === sourceSessionGeneration;
      return epochIsCurrent
        && sourceResourceOwner !== undefined
        && timelineResourceOwnerRef.current === sourceResourceOwner
        && current.connectionState === "connected"
        && current.connectionGeneration === sourceConnectionGeneration
        && current.activeProfile?.id === sourceProfileId
        && current.activeProfile?.serverId === sourceServerId
        && current.activeProfile?.origin === sourceOrigin
        && current.snapshot.generation === sourceSnapshotGeneration
        && current.navigationRevision === sourceNavigationRevision
        && activeSessionIdRef.current === sourceSessionId
        && matchesRoute(current.route);
    };
  };
  const beginDerivedTaskAction = (isSourceCurrent = captureTaskActionSource()) => {
    const occurrence = {};
    derivedTaskActionRef.current = occurrence;
    return { isCurrent: () => derivedTaskActionRef.current === occurrence && isSourceCurrent() };
  };
  const capturePaneMessageAction = (allowSplitPane: boolean, scope: "runtime" | "task" = "runtime"): (() => boolean) => {
    const pane = paneRef.current;
    const view = pane?.ownerDocument.defaultView;
    const locationHash = view?.location.hash;
    const routeHash = appRouteHash(controllerRef.current.state.route);
    const isSourceCurrent = captureTaskActionSource((route) => appRouteHash(route) === routeHash
      && (sessionRouteIsCurrent(route, session.id) || allowSplitPane && route.kind === "session"), scope);
    return () => {
      const current = controllerRef.current.state.snapshot.sessions.find((candidate) => candidate.id === session.id);
      return pane?.isConnected === true && paneRef.current === pane && view?.location.hash === locationHash && isSourceCurrent()
        && current?.backendId === session.backendId && current.targetId === session.targetId;
    };
  };
  const bottomOverlayRef = useRef<HTMLDivElement>(null);
  const composerMessageMentionInsertionIdRef = useRef(0);
  const composerSelectionQuoteInsertionIdRef = useRef(0);
  const composerAttachmentInsertionIdRef = useRef(0);
  const appliedExternalSelectionQuoteInsertionRef = useRef<string | undefined>(undefined);
  const appliedExternalAttachmentInsertionRef = useRef<string | undefined>(undefined);
  const composerLocalDraftEpochRef = useRef(0);
  const rewindDraftRef = useRef<PrepareRewindDraft | null>(null);
  const noteComposerDraftMutation = useCallback(() => { composerLocalDraftEpochRef.current += 1; }, []);
  const shareSelectionBeforeAllRef = useRef<ReadonlySet<string> | undefined>(undefined);
  const messageRewindRequestIdRef = useRef(0);
  const compactConfirmationRef = useRef(compactConfirmation);
  compactConfirmationRef.current = compactConfirmation;
  const messageDeleteRef = useRef(messageDelete);
  messageDeleteRef.current = messageDelete;
  const running = session.state === "running" || session.state === "waiting" || session.state === "retrying";
  const backendModels = models.filter((model) =>
    model.backendId === session.backendId && isRoutableConversationModel(model));
  const backgroundTaskIds = activeBackgroundTaskIds(controller.state.snapshot.backgroundTasks, session.id, running);
  const canStopBackgroundTasks = backend?.capabilities.get("background.tasks.cancel")?.supported === true;
  const navigationProjectName = session.projectId === undefined
    ? t("nav.dialogue")
    : controller.state.snapshot.targets.find((candidate) => candidate.id === session.projectId)?.name
      ?? target?.name
      ?? "Project";
  const activeRetry = useMemo(() => resolveActiveRetry(timeline, session),
    [session.activeRunId, session.activeAttemptId, session.generation, session.state, timeline]);
  const activeCompaction = useMemo(() => resolveActiveCompaction(timeline, session.compacting), [session.compacting, timeline]);
  const inlinePlanVisibility = inlinePlanVisibilityState.sessionId === session.id ? inlinePlanVisibilityState.value : null;
  const handleInlinePlanVisibilityChange = useCallback((value: InlinePlanVisibility | null): void => {
    setInlinePlanVisibilityState((current) => {
      if (
        current.sessionId === session.id &&
        ((current.value === null && value === null) ||
          (current.value !== null && value !== null && current.value.key === value.key && current.value.visible === value.visible))
      ) return current;
      return { sessionId: session.id, value };
    });
  }, [session.id]);
  const canCompact = !reviewReadOnly && !immutableRuntime && session.manualCompaction !== false && sessionCapabilitySupportsTarget(
    backend?.capabilities.get("context.compact"), controller.state.snapshot.targets.find((candidate) => candidate.id === session.targetId)
  );
  const canReportSessionUsage = backend?.capabilities.get("context.usage")?.supported === true;
  const effectiveSessionUsage = statisticsUsage?.sessionId === session.id
    ? statisticsUsage.usage
    : session.usage;
  const canAcknowledgeSessionAttention = backend?.capabilities.get("session.attention")?.supported === true;
  const displayBranch = codeHostDisplayBranch(workspace, session.codeHostPullRequests);
  const codeHostProfile = controller.state.activeProfile;
  const canSignInToCodeHost = !guest && !reviewReadOnly && !session.archived && !session.hidden
    && session.remoteWorkspace === undefined && target?.remoteWorkspace === undefined
    && session.derivationOrigin?.sideChat !== true && session.automationOrigin === undefined && partnerConversation === undefined
    && controller.state.connectionState === "connected" && codeHostProfile?.managedLocal === true
    && sessionRouteIsCurrent(controller.state.route, session.id);
  const canExport = !reviewReadOnly && !immutableRuntime && backend?.capabilities.get("session.export")?.supported === true;
  const derivesWorkspace = backend?.capabilities.get("workspace.derive")?.supported === true;
  const canDeriveWorkspace = session.worktree === undefined || derivesWorkspace;
  const sshCloneBlocked = derivesWorkspace && session.remoteWorkspace?.kind === "ssh" && target?.sshWorktreeDerivationAllowed === false;
  const canClone = !reviewReadOnly && !immutableRuntime && canDeriveWorkspace && !sshCloneBlocked
    && backend?.capabilities.get("session.clone")?.supported === true;
  const canExportPortable = onExportPortableSession !== undefined
    && portableSessionExportSupported(session, controller.state.snapshot);
  const sessionProjectTargets = controller.state.snapshot.targets.filter(
    (candidate) => !candidate.archived && candidate.remoteWorkspace === undefined
  );
  const canAddMessageReference = !reviewReadOnly && backend?.capabilities.get("input.text")?.supported === true;
  const canAddWholeMessageReference = canAddMessageReference && !guest && controller.state.taskSource?.kind !== "joined"
    && !session.hidden && !session.archived && !session.derivationOrigin?.sideChat
    && session.automationOrigin === undefined && (partnerConversation === undefined || partnerConversation.kind === "task");
  const canSendRichAnswer = canAddMessageReference && !session.archived && session.state !== "closed"
    && controller.state.connectionState === "connected" && artifactCatalogDocumentOwner !== undefined;
  const canSendPartnerStarter = canSendRichAnswer && !guest && !immutableRuntime && interaction === undefined
    && controller.state.taskSource?.kind !== "joined"
    && (partnerConversation === undefined || partnerConversation.confirmed && partnerConversation.editable)
    && !queue.some(item => item.sessionId === session.id);
  const partnerStarterAllowed = useRef(canSendPartnerStarter); partnerStarterAllowed.current = canSendPartnerStarter;
  const richAnswerSourceKey = taskSourceKey(controller.state.taskSource ?? { kind: "own" });
  const richAnswerSendOwnerKey = JSON.stringify([timelineResourceOwnerKey, richAnswerSourceKey, controller.state.activeProfile?.id,
    controller.state.activeProfile?.serverId, controller.state.activeProfile?.origin, controller.state.connectionGeneration,
    String(controller.state.snapshot.generation), controller.state.navigationRevision, session.id, String(session.generation), canSendRichAnswer]);
  const [richAnswerDocumentEpoch, setRichAnswerDocumentEpoch] = useState(0);
  const richAnswerSendScope = useMemo(() => ({ key: richAnswerSendOwnerKey, abort: new AbortController() }),
    [richAnswerSendOwnerKey, richAnswerDocumentEpoch, artifactCatalogDocumentOwner]);
  const richAnswerSendScopeRef = useRef(richAnswerSendScope);
  richAnswerSendScopeRef.current = richAnswerSendScope;
  useLayoutEffect(() => {
    if (richAnswerSendScope.abort.signal.aborted) richAnswerSendScope.abort = new AbortController();
    const document = paneRef.current?.ownerDocument;
    const retire = () => richAnswerSendScope.abort.abort();
    const restore = () => setRichAnswerDocumentEpoch(value => value + 1);
    const visibility = () => { if (document?.hidden) retire(); else restore(); };
    document?.addEventListener("visibilitychange", visibility);
    document?.defaultView?.addEventListener("pagehide", retire);
    document?.defaultView?.addEventListener("pageshow", restore);
    return () => {
      retire();
      document?.removeEventListener("visibilitychange", visibility);
      document?.defaultView?.removeEventListener("pagehide", retire);
      document?.defaultView?.removeEventListener("pageshow", restore);
    };
  }, [richAnswerSendScope]);
  const sendRichAnswer = async (text: string, receiptKey: string, partnerStarterEventId?: string): Promise<boolean> => {
    const route = controllerRef.current.state.route;
    const paneOwnsRoute = sessionRouteIsCurrent(route, session.id)
      || allowSplitMessageDelete && route.kind === "session";
    if (!canSendRichAnswer || richAnswerSendScopeRef.current !== richAnswerSendScope || richAnswerSendScope.abort.signal.aborted
      || paneRef.current?.isConnected !== true
      || paneRef.current.ownerDocument !== artifactCatalogDocumentOwner?.document || paneRef.current.ownerDocument.hidden
      || !paneOwnsRoute
      || partnerStarterEventId !== undefined && !partnerStarterAllowed.current) return false;
    return partnerStarterEventId === undefined
      ? controller.sendRichAnswer(session.id, session.generation, receiptKey, text, richAnswerSendScope.abort.signal)
      : controller.sendRichAnswer(session.id, session.generation, receiptKey, text, richAnswerSendScope.abort.signal, partnerStarterEventId);
  };
  const canForkMessage = !reviewReadOnly && !immutableRuntime && canDeriveWorkspace
    && backend?.capabilities.get("session.fork")?.supported === true;
  const canForkHistory = session.historyForkSourceAllowed === true && !guest && !reviewReadOnly && !session.archived && session.derivationOrigin?.sideChat !== true
    && controller.state.taskSource?.kind !== "joined" && (partnerConversation === undefined || partnerConversation.kind === "task")
    && session.remoteWorkspace === undefined && target?.remoteWorkspace === undefined && workspace?.remoteWorkspace === undefined;
  const nativeForkTarget = (item: TimelineItemView) => canForkMessage
    && (item.sourceSessionGeneration === undefined || item.sourceSessionGeneration === session.generation)
    ? resolveMessageForkTarget(item) : undefined;
  const canForkTimelineItem = (item: TimelineItemView): boolean => nativeForkTarget(item) !== undefined
    || canForkHistory && resolveHistoryForkMessage(item) !== undefined;
  const canOpenSideChat = session.sideChatSourceAllowed === true && !guest && !reviewReadOnly && !session.archived && session.derivationOrigin?.sideChat !== true
    && (partnerConversation === undefined || partnerConversation.kind === "task")
    && backend?.capabilities.get("session.side_chat")?.supported === true;
  const visionBridgeRouted = controller.state.snapshot.settings.visionBridge.enabled && session.model !== undefined
    && controller.state.snapshot.settings.visionBridge.targetModels.some((candidate) => candidate.backendId === session.backendId && candidate.providerId === session.model?.providerId && candidate.modelId === session.model.modelId);
  const canAddWorkspaceImage = !reviewReadOnly && resolveComposerAttachmentPolicy(backend, session.model?.supportsImages === true || visionBridgeRouted).images;
  const canOpenWorkspaceReferences = workspace !== undefined && backend?.capabilities.get("workspace.files")?.supported === true;
  const loadTimelineWorkspaceAsset = useCallback(async (path: string) => {
    if (!canOpenWorkspaceReferences || workspace === undefined) throw new Error("Workspace file previews are unavailable.");
    const relativePath = richMediaWorkspacePath(path, workspace.serverPath);
    if (!relativePath) throw new Error("The media path is outside this Workspace.");
    path = relativePath;
    const read = controller.readWorkspaceFile;
    const acquire = controller.getArtifactUrl;
    const releaseArtifact = controller.releaseArtifactUrl;
    const isCurrent = (): boolean => timelineResourceOwnerRef.current === timelineResourceOwnerKey;
    if (!isCurrent()) throw new Error("The workspace preview owner changed.");
    const preview = await read(workspace.id, path);
    if (!isCurrent()) throw new Error("The workspace preview owner changed.");
    if (preview.path !== path || preview.truncated) throw new Error("The workspace image preview is incomplete or changed.");
    const mediaType = preview.mediaType?.split(";", 1)[0]?.trim().toLowerCase();
    let url: string;
    let dispose: () => void;
    if (preview.kind === "text" && /\.svg$/iu.test(preview.path) && mediaType === "image/svg+xml" && preview.text !== undefined) {
      const objectUrls = URL;
      url = objectUrls.createObjectURL(new Blob([preview.text], { type: "image/svg+xml" }));
      dispose = () => objectUrls.revokeObjectURL(url);
    } else if (preview.blobId !== undefined && preview.blobId !== "" && (preview.kind === "image" || /^(?:image|audio|video)\//u.test(mediaType ?? ""))) {
      const blobId = preview.blobId;
      url = await acquire(blobId);
      dispose = () => releaseArtifact(blobId);
    } else {
      throw new Error("The workspace target has no supported media preview.");
    }
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      dispose();
    };
    if (!isCurrent()) {
      release();
      throw new Error("The workspace preview owner changed.");
    }
    return {
      path: preview.path,
      name: preview.name,
      url,
      release,
      ...(preview.mediaType === undefined ? {} : { mediaType: preview.mediaType })
    };
  }, [canOpenWorkspaceReferences, workspace?.id, timelineResourceOwnerKey, controller.readWorkspaceFile, controller.getArtifactUrl, controller.releaseArtifactUrl]);
  const addTimelineWorkspaceImage = useCallback<import("../file-attachment-insertion.js").ImageToChat>((file, editable) => {
    setComposerAttachmentInsertion({ id: ++composerAttachmentInsertionIdRef.current, sessionId: session.id, file: editable?.original ?? file,
      ...(editable ? { annotationStrokes: editable.strokes } : {}) });
  }, [session.id]);
  const canDownloadWorkspaceDirectory = workspace?.remoteWorkspace !== undefined && workspace.trusted && !guest && !reviewReadOnly;
  const downloadWorkspaceDirectory = useMemo(() => {
    const download = controller.downloadWorkspaceDirectory;
    const id = workspace?.id;
    if (download === undefined || id === undefined || !canDownloadWorkspaceDirectory) return undefined;
    return (path: string, context: Parameters<typeof download>[3]) => download(id, path, undefined, context);
  }, [controller.downloadWorkspaceDirectory, workspace?.id, canDownloadWorkspaceDirectory, controller.state.connectionGeneration]);
  // Freeze reviewer input/settings but still expose Stop for the
  // isolated task that is currently running.
  const canAbort = backend?.capabilities.get("turn.abort")?.supported === true;
  const canAbortRetry = backend?.capabilities.get("context.auto_retry")?.supported === true;
  const retryStopAction = resolveRetryStopAction(activeRetry, { canAbortRetry, canAbortRun: canAbort });
  const canStop = session.state === "retrying" ? retryStopAction !== undefined : canAbort;
  const canSwitchModel = !reviewReadOnly && !nativeRuntimeLocked && backend?.capabilities.get("model.switch")?.supported === true;
  const canSetEffort = !reviewReadOnly && !nativeRuntimeLocked && backend?.capabilities.get("model.effort")?.supported === true;
  const canSetFast = !reviewReadOnly && !nativeRuntimeLocked && backend?.capabilities.get("model.fast_mode")?.supported === true;
  const allowedPermissions = advertisedPermissionModes(backend);
  const localAppToolPolicy = session.localAppToolPolicy;
  const canSetPermission = !reviewReadOnly && !nativeRuntimeLocked && localAppToolPolicy === undefined && permissionChangeSupported(backend);
  const canListRuntimeCommands = !reviewReadOnly && !immutableRuntime && backend?.capabilities.get("runtime.commands")?.supported === true;
  const objectiveAccess = guest || session.worktree?.checkoutPending ? "hidden" : objectiveSessionAccess(session, backend, {
    connected: controller.state.connectionState === "connected",
    reviewReadOnly,
    embeddedInFiles: presentation === "filesRail"
  });
  const objectiveReadable = objectiveAccess !== "hidden";
  const objectiveSupported = objectiveAccess === "write";
  useEffect(() => {
    const retiredHandoffs = new Set<string>();
    if (objectiveDialogHandoff !== undefined && (
      !objectiveSupported || !objectiveDialogRequestMatchesOwner(objectiveDialogHandoff, controller, session)
    )) retiredHandoffs.add(objectiveDialogHandoff.id);
    if (objectiveDialogRequest !== undefined && (
      !objectiveSupported || !objectiveDialogRequestMatchesOwner(objectiveDialogRequest, controller, session)
    )) {
      setObjectiveDialogRequest((current) => current === objectiveDialogRequest ? undefined : current);
      if (objectiveDialogRequest.handoffId !== undefined) retiredHandoffs.add(objectiveDialogRequest.handoffId);
    }
    for (const requestId of retiredHandoffs) onObjectiveDialogHandoffHandled?.(requestId);
  }, [controller, objectiveDialogHandoff, objectiveDialogRequest, objectiveSupported, onObjectiveDialogHandoffHandled, session]);
  const activeObjectiveDialogRequest = objectiveDialogRequest !== undefined
    && objectiveSupported
    && objectiveDialogRequestMatchesOwner(objectiveDialogRequest, controller, session)
    ? objectiveDialogRequest
    : undefined;
  const canListSessionResources = !reviewReadOnly && !session.worktree?.checkoutPending
    && controller.state.connectionState === "connected"
    && backend?.capabilities.get("runtime.resources")?.supported === true
    && backend.capabilities.get("input.mention")?.supported === true
    && backend.capabilities.get("input.mention")?.options.includes("resource") === true;
  const composerRuntimeOwner = useMemo(() => ({}), [session.id, backend?.instanceGeneration, controller.state.activeProfile?.id,
    controller.state.activeProfile?.serverId, controller.state.connectionGeneration, canListRuntimeCommands, canListSessionResources]);
  const [composerCommandsObserved, setComposerCommandsObserved] = useState<object>();
  const [composerResourcesObserved, setComposerResourcesObserved] = useState<object>();
  const [composerRuntimeReady, setComposerRuntimeReady] = useState<object>();
  const composerRuntimePending = controller.state.connectionState === "connected" && (canListRuntimeCommands || canListSessionResources)
    && composerRuntimeReady !== composerRuntimeOwner;
  const canListSessionArtifacts = !reviewReadOnly
    && controller.state.connectionState === "connected"
    && backend?.capabilities.get("input.mention")?.supported === true
    && backend.capabilities.get("input.mention")?.options.includes("artifact") === true;
  const canSetPlanMode = !reviewReadOnly && !nativeRuntimeLocked && planModeSupported(backend);
  const canContactOwner = controller.state.activeProfile !== undefined && controller.state.snapshot.revision > 0n;
  const canListSubagents = backend?.capabilities.get("subagents.list")?.supported === true
    && backend.capabilities.get("subagents.detail")?.supported === true;
  const canStopSubagents = backend?.capabilities.get("subagents.stop")?.supported === true;
  const compactInFlight = compactGuardRef.current.isInFlight(session.id);
  const canRequestCompaction = canCompact && !running && activeCompaction === undefined && !compactInFlight
    && hasContextToCompact(session.context, timeline);
  const currentCompactFeedback = compactFeedback !== undefined
    && compactFeedback.sessionId === session.id
    && compactGuardRef.current.isCurrent(session.id, compactFeedback.epoch)
    ? compactFeedback
    : undefined;
  const currentConversationCopyFeedback = conversationCopyFeedback !== undefined
    && conversationCopyFeedback.sessionId === session.id
    && conversationCopyFeedback.ownerEpoch === conversationCopyOwnerEpochRef.current
    && conversationCopyFeedback.documentEpoch === rewindEpochRef.current
    && controller.state.ready && controller.state.connectionState === "connected"
    ? conversationCopyFeedback
    : undefined;
  const conversationCopyFailed = currentConversationCopyFeedback !== undefined
    && ["read-failed", "pagination", "too-large", "clipboard-failed"].includes(currentConversationCopyFeedback.phase);
  const recoveryContext: RecoveryActionContext = {
    ...(reviewReadOnly || session.retryRunId === undefined ? {} : { retryRunId: session.retryRunId }),
    ...(reviewReadOnly || session.activeRunId === undefined ? {} : { activeRunId: session.activeRunId }),
    canAbort,
    canRefresh: controller.state.connectionState !== "disconnected",
    canContactOwner,
    sessionAvailable: true
  };
  const state = controller.state;
  const historyRevision = state.snapshot.timelineHistoryRevisionBySession.get(session.id) ?? 0n;
  const historyOwner = timelineHistoryOwnerKey(state.activeProfile, state.snapshot.generation, session.id, session.generation, historyRevision);
  const deletion = state.snapshot.timelineMessageDeletionBySession?.get(session.id);
  const previousDeletionHistoryOwner = deletion?.revision === historyRevision
    ? timelineHistoryOwnerKey(state.activeProfile, state.snapshot.generation, session.id, session.generation, deletion.previousRevision)
    : undefined;
  const canRestoreDeletionReading = !guest && !reviewReadOnly && !nativeRuntimeLocked && presentation === "standard"
    && state.connectionState === "connected" && state.route.kind === "session" && state.route.sessionId === session.id
    && state.route.messageId === undefined && state.route.partnerId === undefined && state.route.backgroundExtensionId === undefined;
  const [deletionHistoryWindow, setDeletionHistoryWindow] = useState<{
    readonly owner: string;
    readonly navigationRevision: number | undefined;
    readonly items: readonly TimelineItemView[];
  }>();
  const restoredDeletionItems = canRestoreDeletionReading && deletionHistoryWindow?.owner === historyOwner
    && deletionHistoryWindow?.navigationRevision === state.navigationRevision ? deletionHistoryWindow?.items : undefined;
  const readDeletionNeighbor = async (itemId: string, eventId: string, adopt: () => boolean): Promise<void> => {
    if (!canRestoreDeletionReading || historyOwner === undefined) return;
    const sourceIsCurrent = capturePaneMessageAction(false);
    const around = await controller.loadSessionTimelineAround(session.id, eventId, 160).catch(() => undefined);
    if (around === undefined || !sourceIsCurrent()
      || controllerRef.current.state.snapshot.timelineHistoryRevisionBySession.get(session.id) !== historyRevision
      || !around.some((item) => item.id === itemId && item.sourceEventId === eventId) || !adopt()) return;
    setDeletionHistoryWindow({ owner: historyOwner, navigationRevision: state.navigationRevision, items: around });
  };
  const recoveryPresentationTimeline = useMemo(() => projectRuntimeRecoveryTimeline(restoredDeletionItems === undefined
    ? timeline : mergeTimelineWindows(timeline, restoredDeletionItems)), [restoredDeletionItems, timeline]);
  const errorTailProjection = useMemo(() => {
    const candidate = resolveErrorTail(session.id, recoveryPresentationTimeline, queue, running, "none", session.attention);
    return candidate === undefined
      ? undefined
      : resolveErrorTail(session.id, recoveryPresentationTimeline, queue, running, errorTailLocalProjection.read(candidate.localKey), session.attention);
  }, [errorTailRevision, queue, recoveryPresentationTimeline, running, session.attention, session.id]);
  const errorTailRef = useRef(errorTailProjection);
  errorTailRef.current = errorTailProjection;
  const visibleTimeline = useMemo(
    () => recoveryPresentationTimeline.filter((item) => !hidesFromTimelineHistory(item) && !(errorTailProjection?.hideFromTimeline === true && item.id === errorTailProjection.item.id)),
    [errorTailProjection, recoveryPresentationTimeline]
  );
  const messageActionsViewRef = useRef({ canFork: canForkMessage, canForkHistory, timeline: visibleTimeline });
  messageActionsViewRef.current = { canFork: canForkMessage, canForkHistory, timeline: visibleTimeline };
  const derivationOrigin = session.derivationOrigin;
  const personalReportsEnabled = !guest && !reviewReadOnly && session.remoteWorkspace === undefined && controller.state.activeProfile?.managedLocal === true
    && window.jokoDesktop?.capabilities.includes("development.personal") === true;
  const personalReports = usePersonalDevelopmentReports(controller, session.id, personalReportsEnabled);
  const timelineWithPersonalReports = useMemo(() => mergePersonalDevelopmentReports(visibleTimeline, personalReports), [visibleTimeline, personalReports]);
  const personalReportActions = useMemo(() => personalReportsEnabled && controller.state.connectionState === "connected"
    ? { controlPersonalDevelopmentDoctor: controller.controlPersonalDevelopmentDoctor, controlPersonalDevelopmentTask: controller.controlPersonalDevelopmentTask, navigate: controller.navigate, openHttpLink: controller.openHttpLink } : undefined,
    [personalReportsEnabled, controller.state.connectionState, controller.controlPersonalDevelopmentDoctor, controller.controlPersonalDevelopmentTask, controller.navigate, controller.openHttpLink]);
  const derivationOriginNavigation = sessionDerivationOriginRoute(
    derivationOrigin,
    controller.state.snapshot.sessions
  );
  const subagentTaskIds = useMemo(() => new Set(visibleTimeline.flatMap((item) => item.background === undefined ? [] : [item.background.id])), [visibleTimeline]);
  const subagentTaskKey = useMemo(() => visibleTimeline.flatMap((item) => item.background === undefined ? [] : [
    [
      item.background.id,
      item.background.state,
      item.background.runId ?? "",
      item.background.updatedAt?.toString() ?? "",
      item.background.endedAt?.toString() ?? "",
      item.background.progressRatio?.toString() ?? "",
      item.background.detail ?? ""
    ].join("\u0000")
  ]).sort().join("\u0001"), [visibleTimeline]);
  const subagentRuns = timelineSubagentRuns?.sessionId === session.id ? timelineSubagentRuns.runs : new Map<string, SubagentRunView>();
  const subagentRunDetails = timelineSubagentRuns?.sessionId === session.id ? timelineSubagentRuns.details : new Map<string, SubagentRunDetailView>();
  useEffect(() => {
    if (!canReportSessionUsage) {
      setStatisticsUsage(undefined);
      return;
    }
    const request = new AbortController();
    const sourceSessionId = session.id;
    void controllerRef.current.getSessionStatistics(sourceSessionId, request.signal).then((statistics) => {
      if (request.signal.aborted || activeSessionIdRef.current !== sourceSessionId) return;
      setStatisticsUsage({
        sessionId: sourceSessionId,
        ...(statistics.usage === undefined ? {} : { usage: statistics.usage })
      });
    }).catch(() => {
      // The live snapshot remains a truthful fallback when statistics refresh is unavailable.
    });
    return () => request.abort();
  }, [
    canReportSessionUsage,
    session.id,
    session.state,
    session.usage?.inputTokens,
    session.usage?.outputTokens,
    session.usage?.cacheReadTokens,
    session.usage?.cacheWriteTokens,
    session.usage?.totalTokens,
    session.usage?.costMicros,
    session.usage?.currencyCode
  ]);
  useEffect(() => {
    let current = true;
    const requestEpoch = ++timelineSubagentEpochRef.current;
    const sourceSessionId = session.id;
    if (!canListSubagents || subagentTaskIds.size === 0) {
      setTimelineSubagentRuns({ sessionId: sourceSessionId, runs: new Map(), details: new Map() });
      return () => { current = false; };
    }
    void collectTimelineSubagentRuns(subagentTaskIds, (pageToken) => controllerRef.current.listSubagentRuns(sourceSessionId, undefined, pageToken, 100)).then((runs) => {
      if (!current || activeSessionIdRef.current !== sourceSessionId || timelineSubagentEpochRef.current !== requestEpoch) return;
      setTimelineSubagentRuns({ sessionId: sourceSessionId, runs, details: new Map() });
      for (const [taskId, run] of runs) {
        void controllerRef.current.getSubagentRun(sourceSessionId, run.id).then((detail) => {
          if (!current) return;
          setTimelineSubagentRuns((currentState) => {
            if (currentState?.sessionId !== sourceSessionId) return currentState;
            const requestedRun = currentState.runs.get(taskId);
            if (!timelineSubagentDetailResponseIsCurrent({
              sourceSessionId,
              requestEpoch,
              activeSessionId: activeSessionIdRef.current,
              activeEpoch: timelineSubagentEpochRef.current,
              requestedRun,
              detail
            })) return currentState;
            const nextRuns = new Map(currentState.runs);
            nextRuns.set(taskId, detail.run);
            const nextDetails = new Map(currentState.details);
            nextDetails.set(taskId, detail);
            return { sessionId: sourceSessionId, runs: nextRuns, details: nextDetails };
          });
        }).catch(() => {
          // The typed list row remains a truthful fallback when richer detail is unavailable.
        });
      }
    }).catch(() => {
      // A generic background card remains truthful when rich delegated-run detail is unavailable.
    });
    return () => { current = false; };
  }, [canListSubagents, session.id, subagentTaskKey]);
  const stopTimelineSubagent = canStopSubagents ? async (runId: string): Promise<void> => {
    const entry = [...subagentRuns].find(([, candidate]) => candidate.id === runId);
    const taskId = entry?.[0];
    const run = entry?.[1];
    if (taskId === undefined || run === undefined || !run.capabilities.stop || run.state !== "running") {
      throw new Error(t("timeline.subagentStopFailed"));
    }
    const sourceSessionId = session.id;
    await controller.controlSubagent(sourceSessionId, runId, "stop");
    const detail = await controller.getSubagentRun(sourceSessionId, runId).catch(() => undefined);
    if (detail !== undefined && activeSessionIdRef.current === sourceSessionId) {
      setTimelineSubagentRuns((currentState) => {
        if (currentState?.sessionId !== sourceSessionId) return currentState;
        const requestedRun = currentState.runs.get(taskId);
        if (requestedRun === undefined || detail.run.id !== requestedRun.id || detail.run.sessionId !== sourceSessionId || detail.run.revision < requestedRun.revision) return currentState;
        const nextRuns = new Map(currentState.runs);
        nextRuns.set(taskId, detail.run);
        const nextDetails = new Map(currentState.details);
        nextDetails.set(taskId, detail);
        return { sessionId: sourceSessionId, runs: nextRuns, details: nextDetails };
      });
    }
  } : undefined;
  const shareableMessages = useMemo(() => shareableTimelineMessages(visibleTimeline), [visibleTimeline]);
  const shareableMessageIds = useMemo(() => shareableMessages.map((item) => item.id), [shareableMessages]);
  const currentShareSelection = shareSelection?.sessionId === session.id ? shareSelection : undefined;
  const packageOwner = controller.getExtensionAttachmentPreview && controller.adoptExtensionAttachment
    && !guest && !reviewReadOnly && !session.archived && !currentShareSelection && !session.pairedWorkerOrigin
    ? authenticatedConnectionKey(controller.state) : undefined;
  const packageBackend = !packageOwner ? undefined : resourceKindsForBackend(backend).includes("package")
    ? backend : controller.state.snapshot.backends.find(candidate => resourceKindsForBackend(candidate).includes("package"));
  const memorySearchOwner = !guest && !reviewReadOnly && !session.archived && !session.remoteWorkspace && !currentShareSelection
    && controller.savedMemoryApi && controller.state.connectionState === "connected"
    ? JSON.stringify([timelineResourceOwnerKey, controller.state.connectionGeneration, session.generation.toString()]) : undefined;
  useLayoutEffect(() => { if (memorySearch && memorySearch.owner !== memorySearchOwner) setMemorySearch(undefined); }, [memorySearch, memorySearchOwner]);
  const queuedMessageWork = queue.some((item) => item.sessionId === session.id && !["completed", "cancelled", "failed"].includes(item.state));
  const messageActionsIdle = session.state === "idle" && !queuedMessageWork;
  const messageRewindAvailable = !reviewReadOnly && !immutableRuntime && backend?.capabilities.get("session.rewind")?.supported === true;
  const messageRewindSupported = messageActionsIdle && messageRewindAvailable;
  const messageDeleteSupported = !reviewReadOnly && !immutableRuntime && sessionCapabilitySupportsTarget(
    backend?.capabilities.get("session.message_delete"),
    controller.state.snapshot.targets.find(candidate => candidate.id === session.targetId)
  );
  const messageDeleteBlockedReason = messageActionsIdle && activeCompaction === undefined && interaction === undefined
    ? undefined
    : t("timeline.deleteMessageBusy");
  const currentMessageFork = messageFork?.sessionId === session.id ? messageFork : undefined;
  const currentMessageDelete = messageDelete?.isCurrent() === true ? messageDelete : undefined;
  const latestVisibleUserMessage = lastVisibleUserMessage(visibleTimeline);
  const rewindToStartSupported = sessionCapabilitySupportsTarget(
    backend?.capabilities.get("session.rewind_to_start"),
    controller.state.snapshot.targets.find((candidate) => candidate.id === session.targetId)
  );
  const canStopForMessageEdit = (current: SessionView, item: TimelineItemView | undefined, currentQueue: readonly QueueItemView[]) => {
    const runId = current.activeRunId;
    const base = !guest && controllerRef.current.state.taskSource?.kind !== "joined" && !current.hidden
      && current.derivationOrigin?.sideChat !== true && current.automationOrigin === undefined
      && (partnerConversation === undefined || partnerConversation.kind === "task")
      && current.state === "running" && runId !== undefined && current.activeAttemptId !== undefined
      && !stoppingRunIdsRef.current.has(runId) && activeCompaction === undefined && interaction === undefined
      && canAbort && item?.runId === runId && item.sourceEventId !== undefined
      && item.streaming !== true
      && (item.sourceSessionGeneration === undefined || item.sourceSessionGeneration === current.generation)
      && item.sharedTaskAuthor === undefined && item.partnerPrivateOrigin === undefined && item.automationOrigin === undefined
      && item.inputDelivery !== "scheduler" && !hasPendingComposerQueueItems(currentQueue, current.id);
    if (!base || item === undefined) return false;
    if (messageRewindAvailable && item.nativeRewindBefore?.kind === "native_entry") return true;
    const state = controllerRef.current.state;
    const owner = state.snapshot.targets.find(candidate => candidate.id === current.targetId);
    const manifest = state.snapshot.backends.find(candidate => candidate.id === current.backendId);
    return current.historyRewindAllowed === true && !reviewReadOnly && !immutableRuntime
      && !current.archived && !current.compacting && !current.remoteWorkspace
      && workspace?.remoteWorkspace === undefined && owner?.trusted === true && !owner.archived && owner.remoteWorkspace === undefined
      && manifest?.rewindCapabilityKnown === true && manifest.capabilities.get("session.rewind")?.supported !== true
      && historyRewindSourceGeneration(item, current.generation, false) !== undefined;
  };
  const editStopsRun = canStopForMessageEdit(session, latestVisibleUserMessage, queue);
  const editOwner = JSON.stringify([controller.state.activeProfile?.serverId, controller.state.activeProfile?.id,
    controller.state.activeProfile?.origin, session.id]);
  const editOwnerRef = useRef(editOwner);
  editOwnerRef.current = editOwner;
  const currentPendingMessageEdit = pendingMessageEdit?.owner === editOwner ? pendingMessageEdit.edit : undefined;
  const rewindReceipts = session.historyRewindAllowed === true && !guest && !reviewReadOnly && !session.archived && !session.hidden
    && !session.remoteWorkspace && !session.derivationOrigin?.sideChat && controller.state.connectionState === "connected"
    && controller.state.taskSource?.kind !== "joined" ? controller.historyRewindReceipts : undefined;
  const rewindOwner = JSON.stringify([editOwner, session.backendId, session.targetId, session.generation.toString()]);
  const [rewindRecovery, setRewindRecovery] = useState<{ readonly owner: string; readonly receipts: typeof rewindReceipts;
    readonly status: RewindRecoveryStatus }>();
  const [rewindCheck, setRewindCheck] = useState(0);
  const recoveryStatus = rewindReceipts && rewindRecovery?.owner === rewindOwner && rewindRecovery.receipts === rewindReceipts
    ? rewindRecovery.status : undefined;
  const ownsRewindReceipt = (record: PendingHistoryRewind) => {
    const active = controllerRef.current;
    const task = active.state.snapshot.sessions.find(candidate => candidate.id === record.sessionId);
    return rewindReceipts !== undefined && active.historyRewindReceipts === rewindReceipts && active.state.connectionState === "connected"
      && active.state.sessionAccess?.role !== "guest" && active.state.taskSource?.kind !== "joined"
      && task?.historyRewindAllowed === true && task.backendId === record.backendId && task.targetId === record.targetId
      && task.generation >= BigInt(record.generation);
  };
  // Unknown rewinds are owned by the paired task, not by a message still being rendered.
  // A replacement may have removed the source row before the next application startup.
  useEffect(() => {
    if (!rewindReceipts) return;
    let retired = false;
    const navigate = controller.navigateSessionBranch;
    const current = () => !retired && controllerRef.current.historyRewindReceipts === rewindReceipts
      && controllerRef.current.navigateSessionBranch === navigate && activeSessionIdRef.current === session.id;
    const status = (value: RewindRecoveryStatus) => {
      if (current()) setRewindRecovery({ owner: rewindOwner, receipts: rewindReceipts, status: value });
    };
    status("reading");
    void (async () => {
      let record: PendingHistoryRewind | undefined;
      try { record = await rewindReceipts.read(session.id, session.backendId, session.targetId); }
      catch { status("blocked"); return; }
      if (!current()) return;
      if (!record) { status("ready"); return; }
      if (record.sessionId !== session.id || record.targetId !== session.targetId || record.backendId !== session.backendId
        || !ownsRewindReceipt(record)) { status("blocked"); return; }
      try {
        const outcome = await settleHistoryRewind(navigate, record, true);
        if (!current() || !ownsRewindReceipt(record)) return;
        await rewindReceipts.finish(record);
        status(outcome);
      } catch { status("pending"); }
    })();
    return () => { retired = true; };
  }, [rewindReceipts, rewindOwner, rewindCheck, controller.navigateSessionBranch]);
  useEffect(() => {
    if (guest || reviewReadOnly || controller.state.connectionState !== "connected" || controller.messageEditDrafts === undefined) return;
    let retired = false;
    void controller.messageEditDrafts.read(session.id).then(edit => {
      if (retired || editOwnerRef.current !== editOwner) return;
      if (edit !== undefined) setPendingMessageEdit({ owner: editOwner, edit });
    }).catch(() => undefined);
    return () => { retired = true; };
  }, [controller.messageEditDrafts, controller.state.connectionState, editOwner, session.id, guest, reviewReadOnly]);
  const historyRewindGeneration = (item: TimelineItemView): bigint | undefined => {
    const state = controllerRef.current.state;
    if (session.historyRewindAllowed !== true || guest || reviewReadOnly || !messageActionsIdle
      || state.sessionAccess?.role === "guest" || state.taskSource?.kind === "joined" || !state.ready
      || state.connectionState !== "connected" || !state.activeProfile?.id || !state.activeProfile.serverId
      || currentPendingMessageEdit !== undefined || activeCompaction !== undefined || interaction !== undefined
      || (partnerConversation !== undefined && partnerConversation.kind !== "task")
      || workspace?.remoteWorkspace !== undefined || target?.remoteWorkspace !== undefined) return undefined;
    const task = state.snapshot.sessions.find(candidate => candidate.id === session.id);
    const owner = state.snapshot.targets.find(candidate => candidate.id === session.targetId);
    const manifest = state.snapshot.backends.find(candidate => candidate.id === session.backendId);
    if (task?.historyRewindAllowed !== true || task.generation !== session.generation || task.backendId !== session.backendId
      || task.targetId !== session.targetId || task.state !== "idle" || task.archived || task.hidden || task.compacting
      || task.automationOrigin || task.derivationOrigin?.sideChat || task.remoteWorkspace
      || !owner?.trusted || owner.archived || owner.remoteWorkspace || manifest?.rewindCapabilityKnown !== true) return undefined;
    return historyRewindSourceGeneration(item, task.generation, manifest.capabilities.get("session.rewind")?.supported === true);
  };
  const latestHistoryEditable = latestVisibleUserMessage !== undefined
    && (recoveryStatus === "ready" || recoveryStatus === "rejected")
    && historyRewindGeneration(latestVisibleUserMessage) !== undefined;
  const editableMessageId = currentPendingMessageEdit === undefined && !guest && controller.state.taskSource?.kind !== "joined" && !session.archived
    && ((messageRewindSupported || editStopsRun) && canEditVisibleUserMessage(latestVisibleUserMessage, rewindToStartSupported, session.generation)
      || (latestHistoryEditable || editStopsRun && session.historyRewindAllowed === true && backend?.capabilities.get("session.rewind")?.supported !== true)
        && canEditVisibleUserMessage(latestVisibleUserMessage, false, session.generation, true))
    ? latestVisibleUserMessage.id : undefined;
  const canPreviewMessageRewind = (item: TimelineItemView) => item.sourceEventId !== undefined && (
    messageRewindSupported && messageDialogueRewindTarget(item, rewindToStartSupported, session.generation) !== undefined
    || (recoveryStatus === "ready" || recoveryStatus === "rejected") && historyRewindGeneration(item) !== undefined);
  const errorTailActions = errorTailProjection?.bannerVisible === true && errorTailProjection.item.error !== undefined
    ? executableRecoveryActions(errorTailProjection.item.error, recoveryContext)
    : [];
  const errorTailUsageLimitRecovery = errorTailProjection?.bannerVisible === true && errorTailProjection.item.error !== undefined
    ? usageLimitRecoveryHint(errorTailProjection.item.error)
    : null;
  const historyUsageLimitRecovery = !guest && !reviewReadOnly && !running && !session.archived && errorTailUsageLimitRecovery === null
    ? findFailedInputUsageLimit(session.id, recoveryPresentationTimeline, queue)
    : undefined;
  const usageLimitSource = errorTailUsageLimitRecovery === null ? historyUsageLimitRecovery?.item : errorTailProjection?.item;
  // A cold attach can suspend while the previous pane is still interactive.
  // Only a committed history window can replace the visible recovery action.
  const usageLimitSourceRef = useRef<TimelineItemView | undefined>(undefined);
  useLayoutEffect(() => {
    usageLimitSourceRef.current = usageLimitSource;
    return () => { usageLimitSourceRef.current = undefined; };
  }, [usageLimitSource]);
  const taskModelsApi = controller.state.snapshot.settings.taskModelGroupsAvailable === true
    && !guest && !reviewReadOnly && !running && !session.archived
    ? controller.providerGroups?.taskModels : undefined;
  const historyPluginFailure = taskModelsApi?.applySwitch && !historyUsageLimitRecovery && !errorTailProjection?.bannerVisible
    && models.some(model => model.backendId === session.backendId && model.providerId === session.model?.providerId
      && model.source?.nativeAdapterKind === "plugin-acp" && model.source.kind !== "share")
    ? latestFailedOwnerInput(session.id, visibleTimeline, queue) : undefined;
  const modelGroupRecovery = (runId: string | undefined) => taskModelsApi?.applySwitch === undefined || runId === undefined ? undefined
    : <TaskModelGroupSwitchAction key={JSON.stringify([session.id, session.generation.toString(), runId])}
        api={taskModelsApi} sessionId={session.id} generation={session.generation} runId={runId} t={t}
        retry={session.retryRunId !== runId ? undefined : async failedRunId => {
          const owner = controllerRef.current;
          if (activeSessionIdRef.current !== session.id || owner.providerGroups?.taskModels !== taskModelsApi
            || owner.state.snapshot.sessions.find(item => item.id === session.id)?.retryRunId !== failedRunId) return;
          await owner.retry(failedRunId);
        }} />;
  const [pendingUsageLimitRecovery, setPendingUsageLimitRecovery] = useState<{
    readonly itemId: string;
    readonly input: FailedInputIdentity;
    readonly generation: bigint;
    readonly selection: FailedInputModelRead | undefined;
    readonly canRetry: boolean;
    readonly isOwnerCurrent: () => boolean;
    readonly isBindingCurrent: () => boolean;
  }>();
  const stopAllBackgroundTasks = (): void => {
    if (!canStopBackgroundTasks || backgroundStopping || backgroundTaskIds.length === 0) return;
    const taskIds = [...backgroundTaskIds];
    setBackgroundStopping(true);
    setBackgroundStopError(undefined);
    void (async () => {
      let failures = 0;
      for (const taskId of taskIds) {
        try {
          await controller.cancelBackgroundTask(session.id, taskId);
        } catch {
          failures += 1;
        }
      }
      try { await controller.refresh(); } catch { /* Event projection remains authoritative. */ }
      if (failures > 0) setBackgroundStopError(t("runningStatus.stopFailed", { count: failures }));
      setBackgroundStopping(false);
    })();
  };
  const permissionCycleOptions = permissionModesForShortcut(backend, target, controller.state.snapshot.settings.policy.projectTrustRequired);
  const messageHistory = useMemo(() => recoveryPresentationTimeline.flatMap((item): readonly ComposerHistoryEntry[] => {
    if (item.kind !== "user" || item.partnerPrivateOrigin !== undefined || !item.text?.trim()) return [];
    const editorDocument = composerDocumentFromMessage(item.text, item.quotesEncoded === true, {
        sessionId: session.id,
        messageId: item.id,
        role: "user",
        ...(item.sourceEventId === undefined ? {} : { sourceEventId: item.sourceEventId })
      }, "history", item.pastedTextRanges, canAddWholeMessageReference ? item.messageReferences : undefined);
    return [{ text: composerDocumentPlainText(editorDocument), editorDocument }];
  }).reverse(), [recoveryPresentationTimeline, session.id, canAddWholeMessageReference]);
  const durableCommands = useMemo(
    () => commandRefreshSignal.filter((command) => command.sessionId === session.id),
    [commandRefreshSignal, session.id]
  );
  const resourceRefreshKey = useMemo(() => resources
    .filter((resource) => resource.backendId === session.backendId
      && (resource.targetId === undefined || resource.targetId === session.targetId))
    .map((resource) => [resource.id, resource.discoveredRevision, resource.state, resource.enabled ? "1" : "0"].join("\u0000"))
    .sort()
    .join("\u0001"), [resources, session.backendId, session.targetId]);
  const resourceCatalogOwner = useMemo(() => ({}), [
    canListSessionResources,
    controller.state.activeProfile?.id,
    controller.state.activeProfile?.serverId,
    controller.state.connectionState,
    resourceRefreshKey,
    session.backendId,
    session.generation,
    session.id,
    session.targetId
  ]);
  const liveResources = liveResourceCatalog?.owner === resourceCatalogOwner
    ? liveResourceCatalog.resources
    : [];
  const artifactRefreshKey = useMemo(() => timeline.flatMap((item) => item.kind === "artifact" && item.artifact !== undefined
    ? [[item.artifact.id, item.artifact.blobId, item.sequence.toString()].join("\u0000")]
    : []).sort().join("\u0001"), [timeline]);
  const artifactCatalogOwner = useMemo(() => ({}), [
    artifactRefreshKey,
    artifactCatalogDocumentOwner?.document,
    artifactCatalogDocumentOwner?.epoch,
    backend?.id,
    backend?.instanceGeneration,
    backend?.version,
    canListSessionArtifacts,
    controller.state.activeProfile?.id,
    controller.state.activeProfile?.origin,
    controller.state.activeProfile?.serverId,
    controller.state.connectionState,
    controller.state.snapshot.generation,
    controller.state.snapshot.revision,
    session.backendId,
    session.generation,
    session.id,
    session.targetId,
    target?.revision,
    workspace?.id,
    workspace?.revision
  ]);
  const liveArtifacts = artifactCatalogDocumentOwner !== undefined && liveArtifactCatalog?.owner === artifactCatalogOwner
    ? liveArtifactCatalog.artifacts
    : [];
  const historicalSessionMentionCandidates = useMemo(
    () => controller.state.snapshot.sessions.filter((candidate) => candidate.id !== session.id && candidate.state !== "closed"),
    [controller.state.snapshot.sessions, session.id]
  );

  useEffect(() => {
    let current = true;
    const request = new AbortController();
    setLiveCommands(durableCommands);
    if (!canListRuntimeCommands) return () => { current = false; };
    void controllerRef.current.listCommands(session.id, request.signal).then((commands) => {
      if (current) setLiveCommands(commands);
    }).catch(() => {
      // Keep the generation-fenced durable snapshot when a live refresh fails.
    }).finally(() => {
      if (current) setComposerCommandsObserved(composerRuntimeOwner);
    });
    return () => { current = false; request.abort(); };
  }, [canListRuntimeCommands, composerRuntimeOwner, durableCommands, session.id]);

  useEffect(() => {
    const request = new AbortController();
    let current = true;
    if (!canListSessionResources) return () => {
      current = false;
      request.abort();
    };
    void controllerRef.current.listSessionResources(session.id, request.signal).then((catalog) => {
      if (!current) return;
      setLiveResourceCatalog({
        owner: resourceCatalogOwner,
        resources: catalog.every((resource) => resource.sessionId === session.id
          && BigInt(resource.runtimeGeneration) === session.generation)
          ? catalog
          : []
      });
    }).catch(() => {
      if (current && !request.signal.aborted) setLiveResourceCatalog({ owner: resourceCatalogOwner, resources: [] });
    }).finally(() => {
      if (current) setComposerResourcesObserved(composerRuntimeOwner);
    });
    return () => {
      current = false;
      request.abort();
    };
  }, [canListSessionResources, composerRuntimeOwner, resourceCatalogOwner, session.generation, session.id]);

  useEffect(() => {
    if (!composerRuntimePending || canListRuntimeCommands && composerCommandsObserved !== composerRuntimeOwner
      || canListSessionResources && composerResourcesObserved !== composerRuntimeOwner) return;
    let current = true;
    // The catalog reads may have attached a cold task and published its next generation.
    void Promise.resolve().then(() => controllerRef.current.refresh?.()).catch(() => undefined).finally(() => {
      if (current) setComposerRuntimeReady(composerRuntimeOwner);
    });
    return () => { current = false; };
  }, [canListRuntimeCommands, canListSessionResources, composerCommandsObserved, composerResourcesObserved, composerRuntimeOwner, composerRuntimePending]);

  useEffect(() => {
    const request = new AbortController();
    let current = true;
    if (!canListSessionArtifacts || artifactCatalogDocumentOwner === undefined) return () => {
      current = false;
      request.abort();
    };
    void controllerRef.current.listArtifactReferenceCatalog(session.id, session.generation, request.signal).then((catalog) => {
      if (current) setLiveArtifactCatalog({ owner: artifactCatalogOwner, artifacts: catalog });
    }).catch(() => {
      if (current && !request.signal.aborted) setLiveArtifactCatalog({ owner: artifactCatalogOwner, artifacts: [] });
    });
    return () => {
      current = false;
      request.abort();
    };
  }, [artifactCatalogDocumentOwner, artifactCatalogOwner, canListSessionArtifacts, session.generation, session.id]);

  useEffect(() => {
    setComposerMessageMentionInsertion(undefined);
    setComposerSelectionQuoteInsertion(undefined);
    setComposerAttachmentInsertion(undefined);
    setMessageFork(undefined);
    setForkingMessageId(undefined);
    setShareSelection(undefined);
    setMessageRewind(undefined);
    messageDeleteRef.current = undefined;
    setMessageDeleteState(undefined);
    shareSelectionBeforeAllRef.current = undefined;
    messageRewindRequestIdRef.current += 1;
  }, [session.id]);

  useEffect(() => {
    if (selectionQuoteInsertion === undefined || selectionQuoteInsertion.sessionId !== session.id) return;
    const identity = `${selectionQuoteInsertion.sessionId}\u0000${selectionQuoteInsertion.id}`;
    if (appliedExternalSelectionQuoteInsertionRef.current === identity) return;
    appliedExternalSelectionQuoteInsertionRef.current = identity;
    setComposerSelectionQuoteInsertion({
      id: ++composerSelectionQuoteInsertionIdRef.current,
      sessionId: selectionQuoteInsertion.sessionId,
      quotes: [selectionQuoteInsertion.quote],
      onApplied: () => onSelectionQuoteInsertionApplied?.(selectionQuoteInsertion)
    });
  }, [selectionQuoteInsertion, onSelectionQuoteInsertionApplied, session.id]);

  useEffect(() => {
    if (attachmentInsertion === undefined || attachmentInsertion.sessionId !== session.id) return;
    const identity = `${attachmentInsertion.sessionId}\u0000${attachmentInsertion.id}`;
    if (appliedExternalAttachmentInsertionRef.current === identity) return;
    appliedExternalAttachmentInsertionRef.current = identity;
    setComposerAttachmentInsertion({
      id: ++composerAttachmentInsertionIdRef.current,
      sessionId: attachmentInsertion.sessionId,
      file: attachmentInsertion.file,
      ...(attachmentInsertion.annotationStrokes ? { annotationStrokes: attachmentInsertion.annotationStrokes } : {})
    });
  }, [attachmentInsertion, session.id]);

  useEffect(() => {
    setShareSelection((current) => {
      if (current === undefined || current.sessionId !== session.id) return current;
      if (shareableMessageIds.length === 0) return undefined;
      const next = reconcileShareSelection(shareableMessageIds, current.selectedIds, current.anchorId);
      if (sameIds(current.selectedIds, next.selectedIds) && current.anchorId === next.anchorId) return current;
      return { sessionId: current.sessionId, selectedIds: next.selectedIds, ...(next.anchorId === undefined ? {} : { anchorId: next.anchorId }) };
    });
  }, [session.id, shareableMessageIds]);

  useEffect(() => {
    if (currentShareSelection === undefined) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing || isEditableKeyboardTarget(event.target)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        setShareSelection(undefined);
        shareSelectionBeforeAllRef.current = undefined;
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLocaleLowerCase() === "a") {
        event.preventDefault();
        toggleAllShareMessages();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [currentShareSelection, shareableMessageIds]);

  useEffect(() => () => {
    for (const abort of recoveryWaitAbortsRef.current.values()) abort.abort();
    recoveryWaitAbortsRef.current.clear();
  }, [session.id]);

  useLayoutEffect(() => {
    const overlay = bottomOverlayRef.current;
    const pane = paneRef.current;
    const timeline = pane?.querySelector<HTMLElement>(".timeline[data-timeline-session-id]");
    if (overlay === null || pane === null) return;
    const currentTimeline = timeline?.dataset.timelineSessionId === session.id ? timeline : undefined;
    let active = true;
    const report = (): void => {
      if (!active || paneRef.current !== pane || bottomOverlayRef.current !== overlay) return;
      if (currentTimeline !== undefined && pane.contains(currentTimeline)) {
        overlay.style.setProperty("--session-timeline-scrollbar-gutter", `${Math.max(0, currentTimeline.offsetWidth - currentTimeline.clientWidth)}px`);
      }
      setBottomInset(Math.ceil(overlay.getBoundingClientRect().height));
    };
    report();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(report);
    observer?.observe(overlay);
    if (currentTimeline !== undefined) observer?.observe(currentTimeline);
    const view = pane.ownerDocument.defaultView;
    view?.addEventListener("resize", report);
    return () => {
      active = false;
      observer?.disconnect();
      view?.removeEventListener("resize", report);
      overlay.style.removeProperty("--session-timeline-scrollbar-gutter");
    };
  }, [session.id, timelineResourceOwnerKey, visibleTimeline.length === 0]);

  useLayoutEffect(() => {
    compactGuardRef.current.setCurrentSession(session.id);
    setCompactFeedback((current) => current !== undefined && !compactGuardRef.current.isCurrent(current.sessionId, current.epoch)
      ? undefined
      : current);
    const pending = compactConfirmationRef.current;
    if (pending !== undefined && !compactGuardRef.current.isCurrent(pending.request.sessionId, pending.request.epoch)) {
      pending.request.release();
      compactConfirmationRef.current = undefined;
      setCompactConfirmationState(undefined);
      setCompactRevision((current) => current + 1);
    }
    return () => {
      if (compactGuardRef.current.isCurrent(session.id)) compactGuardRef.current.setCurrentSession(null);
    };
  }, [session.id, session.generation, controller.state.connectionGeneration, controller.state.activeProfile?.id, controller.state.activeProfile?.serverId]);

  const setPermission = (mode: PermissionMode): void => {
    if (!canSetPermission) return;
    if (mode === session.permissionMode) return;
    if (mode === "bypassPermissions") {
      setPermissionToConfirm(mode);
      return;
    }
    runAction("permission", () => controller.setPermission(session.id, mode));
  };

  useAppShortcut("cycle-permission-mode", controller.state.preferences.appShortcutOverrides, (event) => {
    if (!canSetPermission || document.body.classList.contains("modal-open")) return false;
    const target = event.target instanceof Element ? event.target : null;
    const editor = target?.closest<HTMLElement>("[data-composer-editor='true']");
    if (editor === undefined || editor === null || paneRef.current?.contains(editor) !== true) return false;
    if (editor instanceof HTMLTextAreaElement && (editor.readOnly || editor.disabled)) return false;
    if (editor.getAttribute("contenteditable") === "false" || editor.getAttribute("aria-disabled") === "true") return false;
    const mode = nextPermissionMode(session.permissionMode, permissionCycleOptions);
    if (mode === null) return false;
    setPermission(mode);
    return true;
  });

  const stopRun = (): void => {
    const runId = session.activeRunId;
    if (!canStop || !running || runId === undefined || stoppingRunIdsRef.current.has(runId)) return;
    const sourceSessionId = session.id;
    stoppingRunIdsRef.current.add(runId);
    setStopRevision((current) => current + 1);
    runAction(`stop:${runId}`, async () => {
      try {
        if (guest) { await controller.abort(runId); return; }
        const hasPendingQueueItems = hasPendingComposerQueueItems(queue, sourceSessionId);
        if (retryStopAction === "abortRetry") {
          await pauseQueueThenAbortRetry(controller, sourceSessionId, runId, hasPendingQueueItems, queueControl?.state === "paused");
        } else {
          await pauseQueueThenAbort(controller, sourceSessionId, runId, hasPendingQueueItems, queueControl?.state === "paused");
        }
      } finally {
        stoppingRunIdsRef.current.delete(runId);
        setStopRevision((current) => current + 1);
      }
    });
  };
  const stopInFlight = session.activeRunId !== undefined && stoppingRunIdsRef.current.has(session.activeRunId);

  const beginMessageEdit = (item: TimelineItemView): boolean => {
    if (item.id !== editableMessageId) return false;
    if (!editStopsRun) return true;
    const sourceIsCurrent = capturePaneMessageAction(false);
    const sourceState = controllerRef.current.state;
    const sourceAbort = controllerRef.current.abort;
    const sourceSession = sourceState.snapshot.sessions.find(candidate => candidate.id === session.id);
    const runId = session.activeRunId;
    const attemptId = session.activeAttemptId;
    const eventId = item.sourceEventId;
    if (!sourceIsCurrent() || sourceSession === undefined || runId === undefined || attemptId === undefined || eventId === undefined
      || sourceSession.activeRunId !== runId || sourceSession.activeAttemptId !== attemptId
      || !canStopForMessageEdit(sourceSession, item, sourceState.snapshot.queue)) return false;
    stoppingRunIdsRef.current.add(runId);
    setStopRevision(current => current + 1);
    runAction(`stop:${runId}`, async () => {
      try {
        if (!sourceIsCurrent() || controllerRef.current.abort !== sourceAbort) throw new Error(t("timeline.editStale"));
        await sourceAbort(runId, { sessionId: session.id, expectedGeneration: session.generation,
          attemptId, messageId: item.messageId ?? item.id, eventId });
      } finally {
        stoppingRunIdsRef.current.delete(runId);
        setStopRevision(current => current + 1);
      }
    });
    return true;
  };

  const performErrorTailRecovery = async (sourceSessionId: string, error: ErrorView, action: ExecutableRecoveryAction): Promise<void> => {
    if (activeSessionIdRef.current !== sourceSessionId) throw new Error(t("errorTail.staleAction"));
    if (action.kind === "retry") {
      if (error.runId === undefined || error.runId !== controllerRef.current.state.snapshot.sessions.find((candidate) => candidate.id === sourceSessionId)?.retryRunId) throw new Error(t("errorTail.staleAction"));
      await controllerRef.current.retry(error.runId);
    } else if (action.kind === "wait") {
      const recoveryKey = `${sourceSessionId}:${error.runId ?? error.code}:${action.id}`;
      const abort = new AbortController();
      recoveryWaitAbortsRef.current.set(recoveryKey, abort);
      try {
        const ready = await waitForRecoveryDelay(action.retryAfterMs, abort.signal);
        if (!ready || activeSessionIdRef.current !== sourceSessionId || controllerRef.current.state.connectionState === "disconnected") throw new Error(t("errorTail.staleAction"));
        await controllerRef.current.refresh();
      } finally {
        if (recoveryWaitAbortsRef.current.get(recoveryKey) === abort) recoveryWaitAbortsRef.current.delete(recoveryKey);
      }
    } else if (action.kind === "resnapshot") {
      await controllerRef.current.refresh();
    } else if (action.kind === "openSession") {
      controllerRef.current.navigate({ kind: "session", sessionId: sourceSessionId });
      await controllerRef.current.setNavigationOpen(true);
    } else if (action.kind === "openDiagnostics" || action.kind === "reauthenticate") {
      window.location.hash = recoverySettingsHash(action.kind);
      await controllerRef.current.setNavigationOpen(true);
    } else if (action.kind === "contactOwner" && canContactOwner) {
      window.location.hash = recoverySettingsHash(action.kind);
      await controllerRef.current.setNavigationOpen(true);
    } else if (action.kind === "abort" && canAbort && error.runId !== undefined && error.runId === session.activeRunId) {
      await controllerRef.current.abort(error.runId);
    } else {
      throw new Error(t("errorTail.staleAction"));
    }
  };

  const handleErrorTailAction = (error: ErrorView, action: ExecutableRecoveryAction): void => {
    if (errorTailProjection?.bannerVisible !== true || errorTailProjection.item.error !== error) return;
    const localKey = errorTailProjection.localKey;
    const sourceSessionId = session.id;
    if (!errorTailLocalProjection.begin(localKey)) return;
    setErrorTailActionFailure(undefined);
    setErrorTailRevision((current) => current + 1);
    void performErrorTailRecovery(sourceSessionId, error, action).then(() => {
      // A recovery request is not itself a read receipt. Running/queue
      // lifecycle state owns suppression, and only a true running transition
      // clears durable error attention.
      errorTailLocalProjection.fail(localKey);
      setErrorTailRevision((current) => current + 1);
    }).catch((failure: unknown) => {
      errorTailLocalProjection.fail(localKey);
      setErrorTailActionFailure({ localKey, message: failure instanceof Error ? failure.message : String(failure) });
      setErrorTailRevision((current) => current + 1);
    });
  };

  const handleErrorTailDismiss = (): void => {
    if (!canAcknowledgeSessionAttention || errorTailProjection?.bannerVisible !== true) return;
    const localKey = errorTailProjection.localKey;
    const cursor = explicitErrorAttentionCursor(session.attention, errorTailProjection.item);
    if (cursor === undefined || !errorTailLocalProjection.begin(localKey)) return;
    setErrorTailActionFailure(undefined);
    setErrorTailRevision((current) => current + 1);
    void controllerRef.current.acknowledgeSessionError(session.id, cursor).then(() => {
      errorTailLocalProjection.dismiss(localKey);
      setErrorTailRevision((current) => current + 1);
    }).catch((failure: unknown) => {
      errorTailLocalProjection.fail(localKey);
      setErrorTailActionFailure({ localKey, message: failure instanceof Error ? failure.message : String(failure) });
      setErrorTailRevision((current) => current + 1);
    });
  };

  const openUsageLimitScheduleDraft = (item: TimelineItemView, hint: UsageLimitRecoveryHint, selection: FailedInputModel | undefined): void => {
    const error = item.error;
    if (error === undefined) return;
    const current = controllerRef.current;
    const profile = current.state.activeProfile;
    if (profile === undefined || current.state.connectionState !== "connected") return;
    const useTaskModel = selection?.kind === "inherited";
    const model = selection?.kind === "override" ? selection.model : undefined;
    const providerId = model?.providerId ?? (useTaskModel ? session.model?.providerId : undefined);
    const modelId = model?.modelId ?? (useTaskModel ? session.model?.modelId : undefined);
    const now = Date.now();
    const accountReset = useTaskModel && providerGroupUsage !== undefined ? providerGroupUsage.resetAt
      : providerAccountUsageResetAt(current.state.snapshot.providers, providerId, now, { backendId: session.backendId, modelId });
    const recovery = usageLimitRecoveryHint(error, now, accountReset) ?? hint;
    stageUsageLimitScheduleIntent(session.id, { ...recovery, model: useTaskModel ? undefined : model ?? null }, {
      serverId: profile.serverId, profileId: profile.id, connectionGeneration: current.state.connectionGeneration
    });
    current.navigate({ kind: "schedules" });
    void current.setNavigationOpen(true);
  };

  const scheduleUsageLimitRecovery = (item: TimelineItemView, hint: UsageLimitRecoveryHint, retryOwner?: () => boolean): void => {
    if (usageLimitSourceRef.current?.id !== item.id || item.error === undefined || guest || reviewReadOnly) return;
    const input = item.failedInput;
    const read = controller.readFailedInputModel;
    if (input === undefined || read === undefined) {
      if (retryOwner === undefined) openUsageLimitScheduleDraft(item, hint,
        item.runId === undefined || providerGroupUsage !== undefined ? { kind: "inherited" } : undefined);
      return;
    }
    const isBindingCurrent = capturePaneMessageAction(true);
    const canRetry = retryOwner === undefined && session.backendId === "pi";
    const isOwnerCurrent = retryOwner ?? beginDerivedTaskAction(canRetry ? capturePaneMessageAction(true, "task") : isBindingCurrent).isCurrent;
    const rememberSelection = (selection: FailedInputModelRead | undefined): void => {
      if (!isOwnerCurrent()) return;
      setPendingUsageLimitRecovery({ itemId: item.id, input, generation: session.generation, selection,
        canRetry, isOwnerCurrent, isBindingCurrent });
    };
    if (!isOwnerCurrent()) return;
    if (!isBindingCurrent()) {
      const current = controllerRef.current.state.snapshot.sessions.find(candidate => candidate.id === session.id);
      if (canRetry && current !== undefined && current.generation > session.generation) rememberSelection({ kind: "runtimeChanged" });
      return;
    }
    runAction(`schedule-recovery:${input.runId}`, async () => {
      rememberSelection(await read(session.id, session.generation, input).catch(() => undefined));
    });
  };
  useEffect(() => {
    if (pendingUsageLimitRecovery === undefined) return;
    const { itemId, input, generation, selection, canRetry, isOwnerCurrent, isBindingCurrent } = pendingUsageLimitRecovery;
    const canRecover = isOwnerCurrent() && !guest && !reviewReadOnly && !session.archived && !running
      && !hasErrorTailQueueContinuation(queue, session.id);
    const source = usageLimitSource?.id === itemId ? usageLimitSource : undefined;
    const current = source?.failedInput;
    const sameInput = current?.operationId === input.operationId && current.queueItemId === input.queueItemId
      && current.runId === input.runId && current.backendId === input.backendId && current.targetId === input.targetId;
    const runtimeChanged = selection?.kind === "runtimeChanged" || generation !== session.generation;
    // A history refresh can temporarily remove the failure without changing its runtime.
    if (canRecover && (timelineHistoryLoading && (runtimeChanged || !sameInput)
      || canRetry && selection?.kind === "runtimeChanged" && session.generation <= generation)) return;
    setPendingUsageLimitRecovery(undefined);
    const hint = errorTailUsageLimitRecovery ?? historyUsageLimitRecovery?.hint;
    if (!canRecover || !sameInput || source === undefined || hint === undefined) return;
    if (selection?.kind !== "runtimeChanged" && generation === session.generation) {
      if (isBindingCurrent()) openUsageLimitScheduleDraft(source, hint, selection);
    } else if (canRetry && session.generation > generation && timelineHistoryError === undefined) {
      // A cold Pi attach requires a new read of the same durable Operation.
      scheduleUsageLimitRecovery(source, hint, isOwnerCurrent);
    }
  });

  const setCompactConfirmation = (value: typeof compactConfirmation): void => {
    compactConfirmationRef.current = value;
    setCompactConfirmationState(value);
  };

  const releaseCompactConfirmation = (): void => {
    const pending = compactConfirmationRef.current;
    if (pending === undefined) return;
    setCompactConfirmation(undefined);
    pending.request.release();
    setCompactRevision((current) => current + 1);
  };

  const requestCompact = (): void => {
    if (!canRequestCompaction) return;
    const request = compactGuardRef.current.tryBegin(session.id);
    if (request === undefined) return;
    const usage = session.context;
    const contextWindow = resolveDisplayContextWindow(usage?.contextWindow ?? 0, session.model?.contextWindow);
    const usedTokens = Math.min(usage?.usedTokens ?? 0, contextWindow);
    setCompactConfirmation({ request, generation: session.generation, ...(usage === undefined ? {} : { usage: {
      usedTokens, contextWindow, percent: Math.round((usedTokens / contextWindow) * 100)
    } }) });
    setCompactRevision((current) => current + 1);
  };

  const confirmCompact = (): void => {
    const pending = compactConfirmationRef.current;
    if (pending === undefined) return;
    setCompactConfirmation(undefined);
    const sourceSessionId = pending.request.sessionId;
    const freshSnapshot = controllerRef.current.state.snapshot;
    const freshSession = freshSnapshot.sessions.find((candidate) => candidate.id === sourceSessionId);
    const freshBackend = freshSession === undefined ? undefined : freshSnapshot.backends.find((candidate) => candidate.id === freshSession.backendId);
    const freshTimeline = freshSnapshot.timelineBySession.get(sourceSessionId) ?? [];
    const stale = !compactGuardRef.current.isCurrent(sourceSessionId, pending.request.epoch)
      || freshSession?.generation !== pending.generation
      || freshSession.manualCompaction === false
      || !sessionCapabilitySupportsTarget(freshBackend?.capabilities.get("context.compact"),
        freshSnapshot.targets.find((candidate) => candidate.id === freshSession.targetId))
      || freshSession.state === "running"
      || freshSession.state === "waiting"
      || freshSession.state === "retrying"
      || resolveActiveCompaction(freshTimeline, freshSession.compacting) !== undefined;
    if (stale) {
      pending.request.release();
      setCompactRevision((current) => current + 1);
      return;
    }
    setCompactFeedback({ sessionId: sourceSessionId, epoch: pending.request.epoch, phase: "busy" });
    void (async () => {
      let feedbackSettled = false;
      try {
        const latestSnapshot = controllerRef.current.state.snapshot;
        const latest = latestSnapshot.sessions.find((candidate) => candidate.id === sourceSessionId);
        const latestBackend = latest === undefined ? undefined : latestSnapshot.backends.find((candidate) => candidate.id === latest.backendId);
        const latestTimeline = latestSnapshot.timelineBySession.get(sourceSessionId) ?? [];
        const compactableContext = latest !== undefined && hasContextToCompact(latest.context, latestTimeline);
        const alreadyPagedBoundary = latest !== undefined && latest.generation === session.generation
          && latest.backendId === session.backendId && latest.context === undefined
          && (latestSnapshot.timelineHistoryRevisionBySession.get(sourceSessionId) ?? 0n) === historyRevision
          && hasContextToCompact(undefined, timeline);
        if (
          !compactGuardRef.current.isCurrent(sourceSessionId, pending.request.epoch)
          || latest?.generation !== pending.generation
          || latest.manualCompaction === false
          || !sessionCapabilitySupportsTarget(latestBackend?.capabilities.get("context.compact"),
            latestSnapshot.targets.find((candidate) => candidate.id === latest.targetId))
          || (!compactableContext && !alreadyPagedBoundary)
          || latest.state === "running"
          || latest.state === "waiting"
          || latest.state === "retrying"
          || resolveActiveCompaction(latestTimeline, latest.compacting) !== undefined
        ) return;
        const outcome = await controllerRef.current.compact(sourceSessionId, undefined, pending.generation);
        if (compactGuardRef.current.isCurrent(sourceSessionId, pending.request.epoch)) {
          feedbackSettled = true;
          setCompactFeedback({
            sessionId: sourceSessionId,
            epoch: pending.request.epoch,
            phase: outcome === "noop" ? "noop" : "compacted"
          });
        }
      } catch {
        if (compactGuardRef.current.isCurrent(sourceSessionId, pending.request.epoch)) {
          feedbackSettled = true;
          setCompactFeedback({
            sessionId: sourceSessionId,
            epoch: pending.request.epoch,
            phase: "failure"
          });
        }
      } finally {
        pending.request.release();
        if (compactGuardRef.current.isCurrent(sourceSessionId, pending.request.epoch)) {
          if (!feedbackSettled) setCompactFeedback((current) => current?.sessionId === sourceSessionId
            && current.epoch === pending.request.epoch
            && current.phase === "busy"
            ? undefined
            : current);
          setCompactRevision((current) => current + 1);
        }
      }
    })();
  };

  const addMessageToComposer = (item: TimelineItemView): void => {
    const mention = createMessageComposerMention(session.id, session.name, item);
    if (!canAddMessageReference || mention === undefined) return;
    const inline = canAddWholeMessageReference && item.automationOrigin === undefined
      ? wholeMessageComposerReference(mention, item) : undefined;
    setComposerMessageMentionInsertion({
      id: ++composerMessageMentionInsertionIdRef.current,
      sessionId: session.id,
      mention,
      ...(inline === undefined ? {} : { inline })
    });
  };

  const addSelectionToComposer = (quotes: readonly ComposerSelectionQuoteDraft[]): void => {
    if (!canAddMessageReference || quotes.length === 0 || quotes.some((quote) => quote.sessionId !== session.id)) return;
    setComposerSelectionQuoteInsertion({
      id: ++composerSelectionQuoteInsertionIdRef.current,
      sessionId: session.id,
      quotes
    });
  };

  const openMessageDelete = (item: TimelineItemView): void => {
    const target = resolveMessageDeleteTarget(item);
    if (!messageDeleteSupported || messageDeleteBlockedReason !== undefined || target === undefined) return;
    if (messageDeleteRef.current?.busy && messageDeleteRef.current.isCurrent()) return;
    const isCurrent = capturePaneMessageAction(allowSplitMessageDelete);
    if (!isCurrent()) return;
    const deleteMessage = controller.deleteSessionMessage;
    const next: ActiveMessageDelete = {
      sessionId: session.id,
      messageId: target.messageId,
      eventId: target.eventId,
      item,
      isCurrent,
      dispatch: () => deleteMessage(session.id, target.eventId, session.generation),
      busy: false
    };
    messageDeleteRef.current = next;
    setMessageDeleteState(next);
  };

  const closeMessageDelete = (): void => {
    if (messageDeleteRef.current?.busy === true) return;
    messageDeleteRef.current = undefined;
    setMessageDeleteState(undefined);
  };

  const confirmMessageDelete = (): void => {
    const pending = messageDeleteRef.current;
    if (pending === undefined || pending.busy || !pending.isCurrent()) return;
    void (async () => {
      try {
        const latestState = controllerRef.current.state;
        const latestSnapshot = latestState.snapshot;
        const latestSession = latestSnapshot.sessions.find((candidate) => candidate.id === pending.sessionId);
        const latestBackend = latestSession === undefined
          ? undefined
          : latestSnapshot.backends.find((candidate) => candidate.id === latestSession.backendId);
        const latestQueuedWork = latestSnapshot.queue.some((candidate) =>
          candidate.sessionId === pending.sessionId
          && !["completed", "cancelled", "failed"].includes(candidate.state));
        const latestItem = visibleTimeline.find((candidate) =>
          candidate.id === pending.messageId && candidate.sourceEventId === pending.eventId
        );
        const latestTarget = latestItem === undefined ? undefined : resolveMessageDeleteTarget(latestItem);
        if (
          latestSession?.state !== "idle"
          || latestSession.compacting === true
          || latestQueuedWork
          || latestSnapshot.interactions.some((candidate) => candidate.sessionId === pending.sessionId)
        ) {
          const blocked = { ...pending, busy: false, error: t("timeline.deleteMessageBusy") };
          messageDeleteRef.current = blocked;
          setMessageDeleteState(blocked);
          return;
        }
        if (
          !sessionCapabilitySupportsTarget(latestBackend?.capabilities.get("session.message_delete"),
            latestSnapshot.targets.find(candidate => candidate.id === latestSession.targetId))
          || latestTarget?.messageId !== pending.messageId
          || latestTarget.eventId !== pending.eventId
        ) {
          const failed = { ...pending, busy: false, error: t("timeline.deleteMessageFailed") };
          messageDeleteRef.current = failed;
          setMessageDeleteState(failed);
          return;
        }
        const inFlight = { ...pending, busy: true, error: undefined };
        messageDeleteRef.current = inFlight;
        setMessageDeleteState(inFlight);
        await pending.dispatch();
        if (!pending.isCurrent() || messageDeleteRef.current !== inFlight) return;
        setShareSelection(undefined);
        shareSelectionBeforeAllRef.current = undefined;
        messageRewindRequestIdRef.current += 1;
        setMessageRewind(undefined);
        setMessageActionResetSignal((value) => value + 1);
        paneRef.current?.ownerDocument.getSelection()?.removeAllRanges();
        messageDeleteRef.current = undefined;
        setMessageDeleteState(undefined);
      } catch {
        const current = messageDeleteRef.current;
        if (!pending.isCurrent() || current?.dispatch !== pending.dispatch) return;
        const failed = { ...current, busy: false, error: t("timeline.deleteMessageFailed") };
        messageDeleteRef.current = failed;
        setMessageDeleteState(failed);
      }
    })();
  };

  const reportMessageForkFailure = (itemId: string, message: string): void => {
    runAction(`fork-message-blocked:${itemId}`, async () => { throw new Error(message); });
  };

  const openSideChat = (quote?: ComposerSelectionQuoteDraft): void => {
    if (!canOpenSideChat) return;
    const owner = beginDerivedTaskAction();
    const sourceSessionId = session.id, sourceGeneration = session.generation;
    const sourceApi = controller;
    runAction(`side-chat:${sourceSessionId}`, async () => {
      if (!sourceApi.readPendingSideChat || !sourceApi.savePendingSideChat) throw new Error(t("session.sideChatRecoveryUnavailable"));
      const previous = await sourceApi.readPendingSideChat(sourceSessionId);
      if (!owner.isCurrent()) return;
      if (previous) { setSideChatRecovery({ record: previous, state: "pending" }); throw new Error(t("session.sideChatCheckOriginal")); }
      const record = normalizePendingSideChatDraft({ operationId: randomUuid(), sourceSessionId, sourceGeneration: sourceGeneration.toString(),
        backendId: session.backendId, targetId: session.targetId, ...(quote === undefined ? {} : { quote }) });
      if (!record) throw new Error(t("session.sideChatRecoveryUnavailable"));
      if (!await sourceApi.savePendingSideChat(sourceSessionId, undefined, record)) throw new Error(t("session.sideChatCheckOriginal"));
      if (!owner.isCurrent()) return;
      setSideChatRecovery({ record, state: "working" });
      try {
        const result = await recoverSideChatDraft(sourceApi, record, { isCurrent: owner.isCurrent, dispatch: true });
        if (!owner.isCurrent()) return;
        if (result.state === "adopted") {
          setSideChatRecovery(undefined);
          if (onSideChatOpened !== undefined) onSideChatOpened(sourceSessionId, result.sessionId);
          else controller.navigate({ kind: "session", sessionId: result.sessionId });
        } else if (result.state === "stale") setSideChatRecoveryReload(value => value + 1);
        else setSideChatRecovery({ record, state: result.state, ...(result.state === "failed" ? { error: result.error, canStartAgain: !result.stateMayHaveChanged } : {}) });
      } catch (error) {
        if (owner.isCurrent()) setSideChatRecovery({ record, state: "pending", error: error instanceof Error ? error.message : t("session.sideChatCheckOriginal") });
        throw error;
      }
    });
  };

  useEffect(() => {
    setSideChatRecovery(undefined); setSideChatRecoveryLoadError(undefined);
    if (!controller.readPendingSideChat || guest || reviewReadOnly) return;
    let retired = false;
    void controller.readPendingSideChat(session.id).then(record => {
      if (!retired && record) setSideChatRecovery({ record, state: "pending" });
    }).catch(error => { if (!retired) setSideChatRecoveryLoadError(error instanceof Error ? error.message : t("session.sideChatRecoveryUnavailable")); });
    return () => { retired = true; };
  }, [controller.readPendingSideChat, controller.state.activeProfile?.id, controller.state.activeProfile?.serverId, controller.state.connectionGeneration,
    session.id, session.generation, guest, reviewReadOnly, sideChatRecoveryReload]);

  const retiredSideChat = sideChatRecovery !== undefined && BigInt(sideChatRecovery.record.sourceGeneration) < session.generation;
  const checkSideChatRecovery = (action: "check" | "append" | "retry" | "restart" | "clear" = "check"): void => {
    const pending = sideChatRecovery;
    if (!pending || pending.state === "working") return;
    const owner = beginDerivedTaskAction(), sourceApi = controller;
    let record = pending.record;
    runAction(`side-chat-check:${record.operationId}`, async () => {
      const dispatch = action === "retry" || action === "restart";
      if (!owner.isCurrent()) return;
      if (record.sourceSessionId !== session.id || BigInt(record.sourceGeneration) > session.generation
        || record.backendId !== session.backendId || record.targetId !== session.targetId
        || (retiredSideChat && dispatch) || (!retiredSideChat && action === "clear")) {
        setSideChatRecovery({ record, state: "failed", error: t("session.sideChatSourceChanged") });
        throw new Error(t("session.sideChatSourceChanged"));
      }
      setSideChatRecovery({ record, state: "working" });
      try {
        if (action === "restart" || action === "clear") {
          const original = await sourceApi.readSideChatOperation?.(record);
          if (!owner.isCurrent()) return;
          if (original?.state !== "failed" || original.stateMayHaveChanged !== false) throw new Error(t("session.sideChatCheckOriginal"));
          if (action === "clear") {
            if (!await sourceApi.savePendingSideChat?.(record.sourceSessionId, record, undefined)) throw new Error(t("session.sideChatCheckOriginal"));
            if (owner.isCurrent()) setSideChatRecovery(undefined);
            return;
          }
          const next = { ...record, operationId: randomUuid() };
          if (!await sourceApi.savePendingSideChat?.(record.sourceSessionId, record, next)) throw new Error(t("session.sideChatCheckOriginal"));
          record = next; if (!owner.isCurrent()) return;
        }
        const result = await recoverSideChatDraft(sourceApi, record, { isCurrent: owner.isCurrent, appendToExisting: action === "append", dispatch });
        if (!owner.isCurrent()) return;
        if (result.state === "adopted") {
          setSideChatRecovery(undefined);
          if (onSideChatOpened !== undefined) onSideChatOpened(session.id, result.sessionId);
          else sourceApi.navigate({ kind: "session", sessionId: result.sessionId });
        } else if (result.state === "stale") setSideChatRecoveryReload(value => value + 1);
        else setSideChatRecovery({ record, state: result.state, ...(result.state === "failed" ? { error: result.error, canStartAgain: !result.stateMayHaveChanged } : {}) });
      } catch (error) {
        if (owner.isCurrent()) setSideChatRecovery({ record, state: "pending", error: error instanceof Error ? error.message : t("session.sideChatCheckOriginal") });
        throw error;
      }
    });
  };

  const forkFromMessage = (item: TimelineItemView): void => {
    const target = nativeForkTarget(item);
    if (!canForkTimelineItem(item) || forkingMessageId !== undefined) return;
    if (messageForkBlocked(visibleTimeline, item, running)) {
      reportMessageForkFailure(item.id, t("timeline.forkBusy"));
      return;
    }
    if (item.sourceEventId === undefined) {
      reportMessageForkFailure(item.id, t("timeline.forkUnavailable"));
      return;
    }
    const confirmation: ActiveMessageFork = {
      sessionId: session.id,
      itemId: item.id,
      messageId: item.messageId ?? item.id,
      eventId: item.sourceEventId,
      nativeEntryId: target?.entryId,
      historyAvailable: resolveHistoryForkMessage(item) !== undefined,
      retainedGeneration: item.sourceSessionGeneration !== undefined && item.sourceSessionGeneration < session.generation,
      readingReceipt: true,
      isCurrent: onSplitMessageForkOpened === undefined ? captureTaskActionSource() : capturePaneMessageAction(true)
    };
    setMessageFork(confirmation);
    void controllerRef.current.readPendingMessageFork(confirmation.sessionId, confirmation.eventId).then((saved) => {
      if (confirmation.isCurrent()) setMessageFork(current => current === confirmation
        ? { ...confirmation, readingReceipt: false, original: saved } : current);
    }).catch(() => {
      if (confirmation.isCurrent()) setMessageFork(current => current === confirmation ? { ...confirmation, readingReceipt: false } : current);
    });
  };

  const confirmMessageFork = (historyTarget?: MessageHistoryForkTarget): void => {
    const pending = messageFork;
    if (pending === undefined || pending.readingReceipt || pending.sessionId !== session.id || messageForkActionRef.current !== undefined) return;
    setMessageFork(undefined);
    if (!pending.isCurrent()) return;
    const currentSource = () => {
      const snapshot = controllerRef.current.state.snapshot;
      const sourceSession = snapshot.sessions.find((candidate) => candidate.id === pending.sessionId);
      if (sourceSession === undefined) return undefined;
      const sourceBackend = snapshot.backends.find((candidate) => candidate.id === sourceSession.backendId);
      if (historyTarget ? !messageActionsViewRef.current.canForkHistory || sourceSession.historyForkSourceAllowed !== true || !currentHistoryForkTarget(snapshot, historyTarget)
        : !messageActionsViewRef.current.canFork || sourceBackend?.capabilities.get("session.fork")?.supported !== true
          || (sourceSession.worktree !== undefined && sourceBackend.capabilities.get("workspace.derive")?.supported !== true)) return undefined;
      const timeline = snapshot.timelineBySession.get(pending.sessionId) ?? [];
      const running = sourceSession.state === "running" || sourceSession.state === "waiting" || sourceSession.state === "retrying";
      return { session: sourceSession, timeline, running };
    };
    const selectedMessage = (item: TimelineItemView | undefined) => {
      if (item === undefined || item.sourceEventId !== pending.eventId || (item.messageId ?? item.id) !== pending.messageId) return undefined;
      const target = historyTarget ? resolveHistoryForkMessage(item) : nativeForkTarget(item);
      return target !== undefined && (historyTarget || target.entryId === pending.nativeEntryId) ? { item, target } : undefined;
    };
    const findMessage = (items: readonly TimelineItemView[]) => items.find((item) => item.id === pending.itemId);
    const actionOwner = beginDerivedTaskAction(pending.isCurrent);
    const { forkMessage, navigate, loadSessionTimelineAround } = controllerRef.current;
    const prepareFork = async (): Promise<PendingMessageFork | undefined> => {
      const source = currentSource();
      if (source === undefined) throw new Error(t("timeline.forkUnavailable"));
      const liveItem = findMessage(source.timeline);
      const selected = selectedMessage(liveItem ?? findMessage(messageActionsViewRef.current.timeline));
      if (selected === undefined) throw new Error(t("timeline.forkUnavailable"));
      if (liveItem !== undefined && messageForkBlocked(source.timeline, liveItem, source.running)) throw new Error(t("timeline.forkBusy"));
      let { item, target } = selected;
      let sourceSessionName = source.session.name;
      if (liveItem === undefined) {
        // A cold row belongs to the persisted active history, even when this
        // connection never observed it on the event stream.
        const history = await loadSessionTimelineAround(pending.sessionId, pending.eventId).catch((cause: unknown) => {
          if (!actionOwner.isCurrent()) return undefined;
          throw new Error(t("timeline.forkUnavailable"), { cause });
        });
        if (!actionOwner.isCurrent() || history === undefined) return;
        const latest = currentSource();
        const persisted = selectedMessage(findMessage(history));
        if (latest === undefined || persisted === undefined) throw new Error(t("timeline.forkUnavailable"));
        const latestLiveItem = findMessage(latest.timeline);
        if (latestLiveItem !== undefined && selectedMessage(latestLiveItem) === undefined) throw new Error(t("timeline.forkUnavailable"));
        const timeline = mergeTimelineWindows(latest.timeline, history);
        if (messageForkBlocked(timeline, persisted.item, latest.running)) throw new Error(t("timeline.forkBusy"));
        ({ item, target } = persisted);
        sourceSessionName = latest.session.name;
      }
      let draft: ComposerDraft | undefined;
      if (target.composerText !== undefined) {
        const editorDocument = composerDocumentFromMessage(target.composerText, item.quotesEncoded === true, {
          sessionId: pending.sessionId,
          messageId: item.id,
          role: "user",
          sourceEventId: pending.eventId
        }, "edit", item.pastedTextRanges);
        draft = {
          text: composerDocumentPlainText(editorDocument),
          editorDocument,
          attachments: [],
          mentions: [],
          deliveryMode: "prompt" as const
        };
      }
      const displayName = t("session.branchSuffix", { name: sourceSessionName }).trim();
      return {
        operationId: randomUuid(), sourceSessionId: pending.sessionId, sourceGeneration: source.session.generation.toString(),
        backendId: source.session.backendId, targetId: source.session.targetId, messageId: pending.messageId, eventId: pending.eventId,
        nativeEntryId: target.entryId, displayName,
        ...(historyTarget ? { historyTarget: { backendId: historyTarget.backendId, providerId: historyTarget.providerId,
          modelId: historyTarget.modelId, effort: historyTarget.effort, fastMode: historyTarget.fastMode } } : {}),
        ...(draft === undefined ? {} : { draft: { text: draft.text, editorDocument: draft.editorDocument } })
      };
    };
    const forkOccurrence = {};
    messageForkActionRef.current = forkOccurrence;
    setForkingMessageId(pending.itemId);
    runAction(`fork-message:${pending.itemId}`, async () => {
      try {
        // The original receipt and draft remain valid even if the native source is offline or its history moved.
        const record = pending.original ?? await prepareFork();
        if (!record || !actionOwner.isCurrent()) return;
        if (record.messageId !== pending.messageId) throw new Error(t("timeline.forkCheckOriginal"));
        const forkedSessionId = await forkMessage(record, actionOwner.isCurrent, pending.original !== undefined);
        if (!actionOwner.isCurrent()) return;
        if (onSplitMessageForkOpened === undefined) navigate({ kind: "session", sessionId: forkedSessionId });
        else onSplitMessageForkOpened({ sessionId: forkedSessionId, sourceMessageId: pending.messageId,
          sourceEventId: pending.eventId, isCurrent: actionOwner.isCurrent });
      } catch (error) {
        if (actionOwner.isCurrent()) {
          if ((error as { readonly code?: unknown } | null)?.code === "MESSAGE_FORK_RESULT_UNKNOWN") {
            throw new Error(t("timeline.forkCheckOriginal"), { cause: error });
          }
          throw error;
        }
      } finally {
        if (messageForkActionRef.current === forkOccurrence) {
          messageForkActionRef.current = undefined;
          setForkingMessageId((current) => current === pending.itemId ? undefined : current);
        }
      }
    });
  };

  const closeShareSelection = (): void => {
    setShareSelection(undefined);
    shareSelectionBeforeAllRef.current = undefined;
  };

  const startShareSelection = (item: TimelineItemView): void => {
    if (!shareableMessageIds.includes(item.id)) return;
    shareSelectionBeforeAllRef.current = undefined;
    setShareSelection({ sessionId: session.id, selectedIds: new Set([item.id]), anchorId: item.id });
  };

  const toggleShareMessage = (itemId: string, extendRange: boolean): void => {
    setShareSelection((current) => {
      if (current === undefined || current.sessionId !== session.id) return current;
      shareSelectionBeforeAllRef.current = undefined;
      const next = toggleShareMessageSelection(shareableMessageIds, current.selectedIds, itemId, extendRange, current.anchorId);
      return { sessionId: current.sessionId, selectedIds: next.selectedIds, ...(next.anchorId === undefined ? {} : { anchorId: next.anchorId }) };
    });
  };

  const toggleAllShareMessages = (): void => {
    setShareSelection((current) => {
      if (current === undefined || current.sessionId !== session.id || shareableMessageIds.length === 0) return current;
      const allSelected = shareableMessageIds.every((id) => current.selectedIds.has(id));
      if (allSelected) {
        const restored = shareSelectionBeforeAllRef.current ?? new Set<string>();
        shareSelectionBeforeAllRef.current = undefined;
        return { sessionId: current.sessionId, selectedIds: new Set(restored), ...(current.anchorId === undefined ? {} : { anchorId: current.anchorId }) };
      }
      if (shareableMessageIds.length > MAXIMUM_RENDERED_SHARE_MESSAGES) return current;
      shareSelectionBeforeAllRef.current = new Set(current.selectedIds);
      return { sessionId: current.sessionId, selectedIds: new Set(shareableMessageIds), ...(current.anchorId === undefined ? {} : { anchorId: current.anchorId }) };
    });
  };

  const sendEditedMessage = async (item: TimelineItemView, text: string): Promise<void> => {
    const sourceSessionId = session.id;
    const nativeTarget = messageRewindSupported ? messageDialogueRewindTarget(item, rewindToStartSupported, session.generation) : undefined;
    const editTarget = nativeTarget ?? ((recoveryStatus === "ready" || recoveryStatus === "rejected")
      && historyRewindGeneration(item) !== undefined ? { kind: "history" as const } : undefined);
    const sourceEventId = item.sourceEventId;
    if (editTarget === undefined || sourceEventId === undefined) throw new Error(t("timeline.rewindUnavailable"));
    const sourceController = {
      send: controllerRef.current.send,
      readDraftSnapshot: controllerRef.current.readDraftSnapshot,
      messageEditDrafts: controllerRef.current.messageEditDrafts,
      getArtifactUrl: controllerRef.current.getArtifactUrl,
      releaseArtifactUrl: controllerRef.current.releaseArtifactUrl
    };
    const sourceGeneration = session.generation;
    const sourceDraftEpoch = composerLocalDraftEpochRef.current;
    const sourceEpoch = rewindEpochRef.current;
    const sourceDocument = paneRef.current?.ownerDocument;
    const sourceNavigationRevision = controllerRef.current.state.navigationRevision;
    const sourceProfile = controllerRef.current.state.activeProfile;
    const sourcePaneIsCurrent = () => rewindEpochRef.current === sourceEpoch
      && paneRef.current?.isConnected === true && paneRef.current.ownerDocument === sourceDocument
      && activeSessionIdRef.current === sourceSessionId
      && controllerRef.current.state.navigationRevision === sourceNavigationRevision
      && controllerRef.current.state.activeProfile?.id === sourceProfile?.id
      && controllerRef.current.state.activeProfile?.serverId === sourceProfile?.serverId
      && controllerRef.current.state.activeProfile?.origin === sourceProfile?.origin;
    const sourceDraftIsCurrent = () => sourcePaneIsCurrent()
      && composerLocalDraftEpochRef.current === sourceDraftEpoch
      && controllerRef.current.readDraftSnapshot === sourceController.readDraftSnapshot
      && controllerRef.current.messageEditDrafts === sourceController.messageEditDrafts;
    const currentBoundary = () => {
      const state = controllerRef.current.state;
      const snapshot = state.snapshot;
      const activeSession = snapshot.sessions.find((candidate) => candidate.id === sourceSessionId);
      const activeBackend = activeSession === undefined ? undefined : snapshot.backends.find((candidate) => candidate.id === activeSession.backendId);
      const activeTarget = activeSession === undefined ? undefined : snapshot.targets.find((candidate) => candidate.id === activeSession.targetId);
      const activeStartSupported = sessionCapabilitySupportsTarget(activeBackend?.capabilities.get("session.rewind_to_start"), activeTarget);
      const activeTimeline = mergeTimelineWindows(snapshot.timelineBySession.get(sourceSessionId) ?? [], messageActionsViewRef.current.timeline);
      const activeUser = lastVisibleUserMessage(activeTimeline.filter((candidate) => !hidesFromTimelineHistory(candidate)));
      const queuedWork = snapshot.queue.some((candidate) => candidate.sessionId === sourceSessionId && !["completed", "cancelled", "failed"].includes(candidate.state));
      if (
        !sourceDraftIsCurrent()
        || state.connectionState !== "connected"
        || state.sessionAccess?.role === "guest" || state.taskSource?.kind === "joined"
        || currentPendingMessageEdit !== undefined
        || !sessionRouteIsCurrent(state.route, sourceSessionId)
        || activeSession?.state !== "idle"
        || activeSession.generation !== sourceGeneration || activeSession.archived
        || controllerRef.current.send !== sourceController.send
        || queuedWork
        || activeUser?.id !== item.id
        || activeUser.sourceEventId !== item.sourceEventId
        || (activeUser.messageId ?? activeUser.id) !== (item.messageId ?? item.id)
      ) return undefined;
      const boundaryMatches = editTarget.kind === "history"
        ? activeSession.historyRewindAllowed === true
          && !reviewReadOnly && !activeSession.hidden && !activeSession.compacting
          && activeSession.automationOrigin === undefined && activeSession.derivationOrigin?.sideChat !== true
          && activeSession.remoteWorkspace === undefined
          && activeTarget?.trusted === true && !activeTarget.archived && activeTarget.remoteWorkspace === undefined
          && activeBackend?.rewindCapabilityKnown === true
          && (partnerConversation === undefined || partnerConversation.kind === "task")
          && historyRewindSourceGeneration(activeUser, activeSession.generation, activeBackend.capabilities.get("session.rewind")?.supported === true) !== undefined
          && canEditVisibleUserMessage(activeUser, false, activeSession.generation, true)
        : activeBackend?.capabilities.get("session.rewind")?.supported === true
          && canEditVisibleUserMessage(activeUser, activeStartSupported, activeSession.generation)
          && sameNativeNavigationTarget(messageDialogueRewindTarget(activeUser, activeStartSupported, activeSession.generation), editTarget);
      if (!boundaryMatches) return undefined;
      return { snapshot, session: activeSession, backend: activeBackend, user: activeUser };
    };
    const initialBoundary = currentBoundary();
    if (initialBoundary === undefined || !sameMessageAttachments(initialBoundary.user.attachments, item.attachments)) {
      throw new Error(t("timeline.editStale"));
    }

    const editorDocument = item.quotesEncoded === true
      ? composerDocumentFromEditedEncodedMessage(item.text ?? "", text, {
        sessionId: sourceSessionId,
        messageId: item.id,
        role: "user",
        ...(item.sourceEventId === undefined ? {} : { sourceEventId: item.sourceEventId })
      }, "edit", item.pastedTextRanges, item.messageReferences)
      : ((item.pastedTextRanges?.length ?? 0) > 0 || (item.messageReferences?.length ?? 0) > 0) && text === (item.text ?? "")
        ? composerDocumentFromMessage(item.text ?? "", false, {
          sessionId: sourceSessionId,
          messageId: item.id,
          role: "user",
          ...(item.sourceEventId === undefined ? {} : { sourceEventId: item.sourceEventId })
        }, "edit", item.pastedTextRanges, item.messageReferences)
        : plainTextToComposerDocument(text);
    const imageRouted = initialBoundary.snapshot.settings.visionBridge.enabled && initialBoundary.session.model !== undefined
      && initialBoundary.snapshot.settings.visionBridge.targetModels.some((candidate) => candidate.backendId === initialBoundary.session.backendId && candidate.providerId === initialBoundary.session.model?.providerId && candidate.modelId === initialBoundary.session.model.modelId);
    const attachmentPolicy = resolveComposerAttachmentPolicy(
      initialBoundary.backend,
      initialBoundary.session.model?.supportsImages === true || imageRouted
    );
    let restoredAttachments: readonly AttachmentDraft[];
    try {
      restoredAttachments = await restoreMessageAttachmentDrafts(
        initialBoundary.user.attachments ?? [],
        attachmentPolicy,
        async (artifact) => {
          if (currentBoundary() === undefined) throw new Error(t("timeline.editStale"));
          const url = await sourceController.getArtifactUrl(artifact.blobId);
          try {
            if (currentBoundary() === undefined) throw new Error(t("timeline.editStale"));
            const response = await fetch(url);
            if (!response.ok) throw new Error("Artifact bytes are unavailable.");
            return await response.blob();
          } finally {
            sourceController.releaseArtifactUrl(artifact.blobId);
          }
        },
        randomUuid
      );
    } catch {
      throw new Error(t("timeline.editAttachmentRestoreFailed"));
    }

    const boundaryAfterLoad = currentBoundary();
    if (boundaryAfterLoad === undefined || !sameMessageAttachments(boundaryAfterLoad.user.attachments, item.attachments)) {
      throw new Error(t("timeline.editStale"));
    }
    const previous = await sourceController.readDraftSnapshot(sourceSessionId);
    const previousDraft = previous.draft;
    if (currentBoundary() === undefined) throw new Error(t("timeline.editStale"));
    const replacementDraft: ComposerDraft = {
      text: composerDocumentPlainText(editorDocument),
      editorDocument,
      attachments: restoredAttachments,
      mentions: [],
      deliveryMode: "prompt",
      ...(previousDraft?.extraDirectoryIds === undefined ? {} : { extraDirectoryIds: previousDraft.extraDirectoryIds })
    };
    const edit = { operationId: randomUuid(), sourceMessageId: item.messageId ?? item.id, sourceEventId, target: editTarget };
    const recovery = { ...edit, expectedGeneration: sourceGeneration, draft: replacementDraft };
    const showPending = () => {
      const pane = paneRef.current;
      if (editOwnerRef.current === editOwner && pane?.isConnected === true && pane.ownerDocument === sourceDocument) {
        setPendingMessageEdit({ owner: editOwner, edit: recovery });
      }
    };
    if (!await sourceController.messageEditDrafts.stage(sourceSessionId, recovery, previous.revision)) {
      const pending = await sourceController.messageEditDrafts.read(sourceSessionId);
      if (pending !== undefined && editOwnerRef.current === editOwner) setPendingMessageEdit({ owner: editOwner, edit: pending });
      throw new Error(t(pending === undefined ? "timeline.editStale" : "timeline.editResultUnknown"));
    }
    try {
      await sourceController.send(sourceSessionId, replacementDraft, { expectedGeneration: sourceGeneration,
        messageEdit: { ...edit, assertCurrent: () => {
          const boundary = currentBoundary();
          if (boundary === undefined || !sameMessageAttachments(boundary.user.attachments, item.attachments)) throw new Error(t("timeline.editStale"));
        } } });
    } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      if (code === "MESSAGE_EDIT_RESULT_UNKNOWN") {
        showPending();
        throw new Error(t("timeline.editResultUnknown"));
      }
      try {
        await sourceController.messageEditDrafts.finish(sourceSessionId, edit.operationId, code === "NATIVE_NAVIGATION_SYNC_UNKNOWN" || !sourcePaneIsCurrent());
      } catch (cause) {
        showPending();
        throw new Error(t("timeline.editDraftRestoreFailed"), { cause });
      }
      throw error;
    }
    await sourceController.messageEditDrafts.finish(sourceSessionId, edit.operationId, false).catch(showPending);
    if (sourcePaneIsCurrent()) setFollowLatestSignal(current => current + 1);
  };

  const checkPendingMessageEdit = async (edit: PendingMessageEdit): Promise<void> => {
    const source = controllerRef.current;
    const sourceSessionId = session.id;
    const sourcePane = paneRef.current;
    if (editOwnerRef.current !== editOwner || sourcePane?.isConnected !== true || source.state.connectionState !== "connected") return;
    let accepted: boolean;
    let rejected: unknown;
    try { accepted = await source.confirmMessageEdit(sourceSessionId, edit.expectedGeneration, edit); }
    catch (error) { accepted = false; rejected = error; }
    if (!accepted && rejected === undefined) throw new Error(t("timeline.editResultUnknown"));
    await source.messageEditDrafts.finish(sourceSessionId, edit.operationId, rejected !== undefined);
    setPendingMessageEdit(current => current?.edit.operationId === edit.operationId ? undefined : current);
    if (editOwnerRef.current === editOwner && paneRef.current === sourcePane) {
      setMessageActionResetSignal(current => current + 1);
      if (accepted) setFollowLatestSignal(current => current + 1);
    }
    if (rejected !== undefined) throw rejected;
  };

  const retainedFileRunId = (row: TimelineItemView): string | undefined => {
    const source = row.sourceRunOwner;
    const latest = controllerRef.current.state.snapshot;
    const task = latest.sessions.find(candidate => candidate.id === session.id);
    const owner = latest.targets.find(candidate => candidate.id === session.targetId);
    if (!source?.confirmed || source.sessionId !== session.id || source.backendId !== session.backendId
      || source.targetId !== session.targetId || !source.runId || source.runId !== row.runId
      || !task || !workspace?.trusted || workspace.targetId !== task.targetId
      || workspace.id !== (task.localWorkspace?.workspaceId ?? task.worktree?.workspaceId ?? owner?.workspaceId)
      || latest.backends.find(candidate => candidate.id === task.backendId)?.capabilities.get("workspace.rewind")?.supported !== true
      || historyRewindGeneration(row) === undefined) return undefined;
    return source.runId;
  };

  const previewMessageRewind = (item: TimelineItemView): void => {
    if (!canPreviewMessageRewind(item) || item.sourceEventId === undefined) return;
    const native = messageRewindSupported ? messageDialogueRewindTarget(item, rewindToStartSupported, session.generation) : undefined;
    let navigationTarget: ActiveMessageRewind["target"];
    if (native !== undefined) navigationTarget = native;
    else {
      const sourceGeneration = historyRewindGeneration(item);
      if (sourceGeneration === undefined || !rewindReceipts || !item.messageId) return;
      const inSnapshot = controller.state.snapshot.timelineBySession.get(session.id)?.some(row => row.id === item.id) === true;
      const record = { operationId: randomUuid(), sessionId: session.id, backendId: session.backendId,
        targetId: session.targetId, generation: session.generation.toString(), sourceGeneration: sourceGeneration.toString(),
        messageId: item.messageId, eventId: item.sourceEventId };
      navigationTarget = { kind: "history", sourceGeneration, receipts: rewindReceipts, record, inSnapshot };
    }
    const history = navigationTarget.kind === "history";
    const ownsHistory = history ? capturePaneMessageAction(false) : undefined;
    if (ownsHistory && !ownsHistory()) return;
    rewindDraftContinuationOwnerRef.current = undefined;
    setRewindDraftContinuation(undefined);
    const requestId = ++messageRewindRequestIdRef.current;
    const runId = history ? retainedFileRunId(item) : messageRoundRunId(visibleTimeline, item.id);
    const filesSupported = workspace !== undefined && backend?.capabilities.get("workspace.rewind")?.supported === true && runId !== undefined;
    const sourceController = controllerRef.current;
    const generation = session.generation;
    const sourceEpoch = rewindEpochRef.current;
    const sourceDocument = paneRef.current?.ownerDocument;
    const navigationRevision = controllerRef.current.state.navigationRevision;
    const isCurrent = () => rewindEpochRef.current === sourceEpoch
      && (ownsHistory === undefined || ownsHistory() && controllerRef.current.state.activeProfile?.deviceId === sourceController.state.activeProfile?.deviceId)
      && paneRef.current?.isConnected === true && paneRef.current.ownerDocument === sourceDocument
      && controllerRef.current.state.navigationRevision === navigationRevision
      && sessionRouteIsCurrent(controllerRef.current.state.route, session.id)
      && messageRewindRequestIdRef.current === requestId
      && activeSessionIdRef.current === session.id
      && controllerRef.current.navigateSessionBranch === sourceController.navigateSessionBranch
      && controllerRef.current.state.snapshot.sessions.find((candidate) => candidate.id === session.id)?.generation === generation;
    setMessageRewind({ requestId, sessionId: session.id, itemId: item.id, sourceMessageId: item.messageId ?? item.id,
      sourceEventId: item.sourceEventId, completionCursor: item.completionCursor,
      target: navigationTarget, generation, navigate: sourceController.navigateSessionBranch, executeWorkspaceRewind: sourceController.executeWorkspaceRewind,
      isCurrent, history, loadingFiles: filesSupported });
    if (!filesSupported || workspace === undefined || runId === undefined) return;
    const sourceSessionId = session.id;
    const workspaceId = workspace.id;
    const ownsFiles = captureTaskActionSource();
    void (async () => {
      try {
        const changeSets = await sourceController.listWorkspaceChangeSets(workspaceId, sourceSessionId);
        if (!isCurrent()) return;
        if (!ownsFiles()) throw new Error(t("timeline.rewindFilesUnavailable"));
        if (history && changeSets.filter(change => change.runId === runId).length > 1) throw new Error(t("timeline.rewindFilesUnavailable"));
        const changeSet = changeSetForMessageRound(changeSets, runId);
        if (changeSet === undefined) {
          if (messageRewindRequestIdRef.current === requestId && activeSessionIdRef.current === sourceSessionId) {
            setMessageRewind((current) => current?.sessionId === sourceSessionId && current.itemId === item.id ? { ...current, loadingFiles: false } : current);
          }
          return;
        }
        const preview = navigationTarget.kind === "history"
          ? await sourceController.previewWorkspaceRewind(workspaceId, changeSet.id, {
            sessionId: sourceSessionId, expectedGeneration: generation,
            sourceMessageId: navigationTarget.record.messageId, sourceEventId: navigationTarget.record.eventId
          })
          : await sourceController.previewWorkspaceRewind(workspaceId, changeSet.id);
        if (!isCurrent()) return;
        if (!ownsFiles() || preview.changeSetId !== changeSet.id) throw new Error(t("timeline.rewindFilesUnavailable"));
        const historyPreview = history ? preview.historyPreview : undefined;
        if (historyPreview && (historyPreview.id === preview.id || historyPreview.changeSetId !== changeSet.id)) {
          throw new Error(t("timeline.rewindFilesUnavailable"));
        }
        if (history && !historyPreview && preview.inversePaths.length === 0 && !preview.gaps.length && !preview.conflicts.length) {
          setMessageRewind(current => current?.requestId === requestId ? { ...current, loadingFiles: false } : current);
          return;
        }
        setMessageRewind(current => current?.requestId === requestId ? { ...current, loadingFiles: false, preview, historyPreview,
          fileSource: { workspaceId, runId }, ownsFilePreview: ownsFiles } : current);
      } catch {
        if (!isCurrent()) return;
        setMessageRewind((current) => current?.sessionId === sourceSessionId && current.itemId === item.id ? { ...current, loadingFiles: false, filePreviewError: t("timeline.rewindFilesUnavailable") } : current);
      }
    })();
  };

  const closeMessageRewind = (requestId: number | undefined): void => {
    if (messageRewindRequestIdRef.current === requestId) messageRewindRequestIdRef.current += 1;
    setMessageRewind((current) => current?.requestId === requestId ? undefined : current);
  };

  const readCurrentRewindMessage = (rewind: ActiveMessageRewind): TimelineItemView => {
    const latest = controllerRef.current.state.snapshot;
    const latestSession = latest.sessions.find((candidate) => candidate.id === rewind.sessionId);
    const latestBackend = latestSession === undefined ? undefined : latest.backends.find((candidate) => candidate.id === latestSession.backendId);
    const latestTarget = latestSession === undefined ? undefined : latest.targets.find((candidate) => candidate.id === latestSession.targetId);
    const latestQueuedWork = latest.queue.some((candidate) => candidate.sessionId === rewind.sessionId && !["completed", "cancelled", "failed"].includes(candidate.state));
    if (!rewind.isCurrent() || latestSession?.state !== "idle" || latestQueuedWork || !latestBackend) throw new Error(t("timeline.rewindStale"));
    const visible = messageActionsViewRef.current.timeline.find((item) => item.id === rewind.itemId);
    const inSnapshot = latest.timelineBySession.get(rewind.sessionId)?.find((item) => item.id === rewind.itemId);
    const currentItem = inSnapshot ?? visible;
    if (latestSession.generation !== rewind.generation || controllerRef.current.navigateSessionBranch !== rewind.navigate
      || currentItem === undefined || currentItem.sourceEventId !== rewind.sourceEventId
      || (currentItem.messageId ?? currentItem.id) !== rewind.sourceMessageId || currentItem.completionCursor !== rewind.completionCursor) {
      throw new Error(t("timeline.rewindStale"));
    }
    if (rewind.target.kind === "history") {
      if (rewind.target.inSnapshot && !inSnapshot || !visible || visible.sourceEventId !== rewind.sourceEventId || visible.messageId !== rewind.sourceMessageId
        || visible.completionCursor !== rewind.completionCursor || visible.text !== currentItem.text
        || historyRewindGeneration(visible) !== rewind.target.sourceGeneration
        || historyRewindGeneration(currentItem) !== rewind.target.sourceGeneration) throw new Error(t("timeline.rewindStale"));
    } else if (latestBackend.capabilities.get("session.rewind")?.supported !== true
      || !sameNativeNavigationTarget(messageDialogueRewindTarget(currentItem,
        sessionCapabilitySupportsTarget(latestBackend.capabilities.get("session.rewind_to_start"), latestTarget), rewind.generation), rewind.target)) {
      throw new Error(t("timeline.rewindStale"));
    }
    return currentItem;
  };

  const rewindDialogue = async (withFiles = false): Promise<void> => {
    const rewind = messageRewind;
    if (rewind === undefined || !rewind.isCurrent() || rewind.sessionId !== session.id) throw new Error(t("timeline.rewindUnavailable"));
    const item = readCurrentRewindMessage(rewind);
    if (rewind.target.kind === "history") {
      const { receipts } = rewind.target;
      const restore = (): PendingHistoryRewind["historyFileRestore"] => {
        const plan = rewind.historyPreview;
        if (rewind.checkOnly || !plan || !workspace?.trusted || rewind.fileSource?.workspaceId !== workspace.id
          || retainedFileRunId(readCurrentRewindMessage(rewind)) !== rewind.fileSource.runId || !rewind.ownsFilePreview?.()
          || !canRestoreRewindFiles(plan) || !plan.expiresAt || plan.expiresAt <= Date.now()
          || plan.changeSetId !== rewind.preview?.changeSetId || plan.id === rewind.preview.id
          || !canRewindFromTimeline(backend, workspace) || reviewReadOnly) throw new Error(t("timeline.rewindStale"));
        return { workspaceId: workspace.id, previewId: plan.id, changeSetId: plan.changeSetId };
      };
      const record = withFiles ? { ...rewind.target.record, historyFileRestore: restore() } : rewind.target.record;
      if (receipts !== rewindReceipts || !ownsRewindReceipt(record)) throw new Error(t("timeline.rewindStale"));
      let claimed: boolean;
      try {
        claimed = await receipts.claim(record);
        if (!claimed) {
          const previous = await receipts.read(record.sessionId, record.backendId, record.targetId);
          if (!previous || previous.operationId !== record.operationId || previous.generation !== record.generation
            || previous.messageId !== record.messageId || previous.eventId !== record.eventId || previous.sourceGeneration !== record.sourceGeneration
            || previous.historyFileRestore?.previewId !== record.historyFileRestore?.previewId
            || previous.historyFileRestore?.changeSetId !== record.historyFileRestore?.changeSetId
            || previous.historyFileRestore?.workspaceId !== record.historyFileRestore?.workspaceId) {
            setRewindRecovery({ owner: rewindOwner, receipts, status: "pending" });
            throw new Error(t("timeline.historyRewindStorage"));
          }
        }
      } catch { throw new Error(t("timeline.historyRewindStorage")); }
      const checkOnly = !claimed || rewind.checkOnly === true;
      try {
        if (!rewind.isCurrent() || !ownsRewindReceipt(record)) throw new Error(t("timeline.rewindStale"));
        readCurrentRewindMessage(rewind);
        if (withFiles && !checkOnly) restore();
      } catch (error) {
        if (!checkOnly) await receipts.finish(record);
        throw error;
      }
      setRewindRecovery({ owner: rewindOwner, receipts, status: "pending" });
      setMessageRewind(current => current?.requestId === rewind.requestId && current.target.kind === "history"
        ? { ...current, checkOnly: true, target: { ...current.target, record } } : current);
      const outcome = await settleHistoryRewind(rewind.navigate, record, checkOnly);
      if (!ownsRewindReceipt(record)) throw new Error(t("timeline.rewindStale"));
      await receipts.finish(record);
      if (rewind.isCurrent()) setRewindRecovery({ owner: rewindOwner, receipts, status: outcome });
      return;
    }
    const text = rewind.target.kind === "native_entry" && !guest && !reviewReadOnly && session.derivationOrigin?.sideChat !== true
      && item.sourceEventId === rewind.sourceEventId && item.completionCursor === rewind.completionCursor
      && controllerRef.current.state.taskSource?.kind !== "joined"
      && (partnerConversation === undefined || partnerConversation.kind === "task") ? plainMessageRewindDraftText(item) : undefined;
    const prepare = rewindDraftRef.current;
    let restore: Awaited<ReturnType<PrepareRewindDraft>> = undefined;
    let preparedRevision: number | undefined;
    let draftFailed = false;
    const sourcePane = paneRef.current;
    const sourceDocumentEpoch = paneDocumentEpochRef.current;
    const sourceDraftEpoch = composerLocalDraftEpochRef.current;
    const sourceState = controllerRef.current.state;
    const sourceProfile = sourceState.activeProfile;
    if (text !== undefined && prepare !== null) {
      try { restore = await prepare(rewind.isCurrent, revision => { preparedRevision = revision; }); }
      catch { draftFailed = true; }
      const current = readCurrentRewindMessage(rewind);
      if (current.sourceEventId !== item.sourceEventId || current.completionCursor !== item.completionCursor || plainMessageRewindDraftText(current) !== text) {
        restore = undefined;
        draftFailed = false;
      }
    }
    let sameGenerationConfirmed = false;
    let replacementConfirmed = false;
    let continuation: RewindDraftContinuation | undefined;
    if (restore !== undefined && preparedRevision !== undefined && text !== undefined) {
      const owner = {};
      const isCurrent = () => {
        const state = controllerRef.current.state;
        const task = state.snapshot.sessions.find(candidate => candidate.id === rewind.sessionId);
        return rewindDraftContinuationOwnerRef.current === owner && paneRef.current === sourcePane && sourcePane?.isConnected === true
          && paneDocumentEpochRef.current === sourceDocumentEpoch && composerLocalDraftEpochRef.current === sourceDraftEpoch
          && activeSessionIdRef.current === rewind.sessionId && task !== undefined && task.backendId === session.backendId && task.targetId === session.targetId
          && state.connectionState === "connected" && state.connectionGeneration === sourceState.connectionGeneration
          && state.sessionAccess?.role !== "guest" && state.taskSource?.kind !== "joined"
          && state.snapshot.generation === sourceState.snapshot.generation && state.navigationRevision === sourceState.navigationRevision
          && state.activeProfile?.serverId === sourceProfile?.serverId && state.activeProfile?.id === sourceProfile?.id
          && controllerRef.current.navigateSessionBranch === rewind.navigate && sessionRouteIsCurrent(state.route, rewind.sessionId);
      };
      const finish = (error?: unknown) => {
        if (rewindDraftContinuationOwnerRef.current !== owner) return;
        if (error !== undefined && isCurrent()) {
          runAction(`rewind-draft:${rewind.itemId}`, async () => { throw new Error(t("timeline.rewindDraftRestoreFailed"), { cause: error }); });
        }
        rewindDraftContinuationOwnerRef.current = undefined;
        setRewindDraftContinuation(undefined);
      };
      rewindDraftContinuationOwnerRef.current = owner;
      continuation = { sourceGeneration: rewind.generation, revision: preparedRevision, text, isCurrent, finish };
      setRewindDraftContinuation(continuation);
    }
    const replacement = continuation;
    try {
      await rewind.navigate(rewind.sessionId, rewind.target, {
        expectedGeneration: rewind.generation,
        sourceMessage: { messageId: rewind.sourceMessageId, eventId: rewind.sourceEventId },
        ...(restore === undefined ? {} : { onSameGenerationConfirmed: () => { sameGenerationConfirmed = true; } }),
        ...(replacement === undefined ? {} : { onReplacementConfirmed: (generation: bigint, readGeneration: () => Promise<bigint | undefined>) => {
          if (!replacement.isCurrent()) return;
          replacementConfirmed = true;
          setRewindDraftContinuation({ ...replacement, confirmation: { generation, readGeneration } });
        } })
      });
    } finally { if (!replacementConfirmed) replacement?.finish(); }
    if (!rewind.isCurrent() || text === undefined) return;
    try { if (sameGenerationConfirmed) await restore?.(text); }
    catch { draftFailed = true; }
    if (draftFailed && rewind.isCurrent()) {
      runAction(`rewind-draft:${rewind.itemId}`, async () => { throw new Error(t("timeline.rewindDraftRestoreFailed")); });
    }
  };

  const rewindFilesOnly = async (): Promise<void> => {
    const rewind = messageRewind;
    const preview = rewind?.preview;
    if (rewind === undefined || rewind.checkOnly || !rewind.isCurrent() || preview === undefined || workspace === undefined
      || rewind.fileSource?.workspaceId !== workspace.id
      || rewind.sessionId !== session.id || !rewind.ownsFilePreview?.() || !canRestoreRewindFiles(preview)
      || (preview.expiresAt !== undefined && preview.expiresAt <= Date.now())
      || !canRewindFromTimeline(backend, workspace) || reviewReadOnly) {
      throw new Error(t("timeline.rewindFilesUnavailable"));
    }
    if (controllerRef.current.executeWorkspaceRewind !== rewind.executeWorkspaceRewind
      || controllerRef.current.state.snapshot.sessions.find((candidate) => candidate.id === rewind.sessionId)?.generation !== rewind.generation) throw new Error(t("timeline.rewindStale"));
    if (rewind.target.kind === "history") {
      const current = readCurrentRewindMessage(rewind);
      if (retainedFileRunId(current) !== rewind.fileSource.runId || rewind.target.receipts !== rewindReceipts
        || !ownsRewindReceipt(rewind.target.record)) throw new Error(t("timeline.rewindStale"));
    }
    await rewind.executeWorkspaceRewind(workspace.id, preview.id, preview.changeSetId, false);
  };

  const gamepadSettingAction = (kind: "plan" | "model", action: () => Promise<void>): void => {
    const key = `${timelineResourceOwnerKey}:${session.generation}:${kind}`;
    if (gamepadSettingFlightsRef.current.has(key)) return;
    gamepadSettingFlightsRef.current.add(key);
    runAction(`gamepad-${kind}:${session.id}`, async () => {
      try { await action(); } finally { gamepadSettingFlightsRef.current.delete(key); }
    });
  };
  const changeGamepadModelSetting = (change: "fast" | "increase" | "decrease"): void => {
    const model = session.model;
    if (model === undefined || !modelSourceAccess(backend, model, model, controller.state.snapshot.providers).available) return;
    if (change === "fast") {
      if (!canSetFast || !model.supportsFast) return;
      gamepadSettingAction("model", () => controller.setModel(session.id, model.providerId, model.modelId, session.effort, !session.fastMode));
      return;
    }
    if (!canSetEffort || model.efforts.length === 0) return;
    const previous = model.efforts.indexOf(session.effort ?? "");
    const index = previous < 0 ? change === "increase" ? 0 : model.efforts.length - 1
      : Math.max(0, Math.min(model.efforts.length - 1, previous + (change === "increase" ? 1 : -1)));
    const effort = model.efforts[index];
    if (effort === undefined || effort === session.effort) return;
    gamepadSettingAction("model", () => controller.setModel(session.id, model.providerId, model.modelId, effort, session.fastMode));
  };
  const copyConversationMarkdown = (): void => {
    const sourceDocument = paneRef.current?.ownerDocument;
    const sourceController = controllerRef.current;
    const sourceState = sourceController.state;
    if (sourceDocument === undefined || !sourceState.ready || sourceState.connectionState !== "connected") return;
    const sourceSessionId = session.id;
    const sourceGeneration = session.generation;
    const sourceSnapshotGeneration = sourceState.snapshot.generation;
    const sourceNavigationRevision = sourceState.navigationRevision;
    const sourceProfileId = sourceState.activeProfile?.id;
    const sourceServerId = sourceState.activeProfile?.serverId;
    const ownerEpoch = conversationCopyOwnerEpochRef.current;
    const documentEpoch = rewindEpochRef.current;
    const operation = { ownerEpoch, sourceSessionId, abort: new AbortController() };
    if (conversationCopyFlightRef.current?.ownerEpoch === ownerEpoch
      && conversationCopyFlightRef.current.sourceSessionId === sourceSessionId) return;
    conversationCopyFlightRef.current = operation;
    const isCurrent = (): boolean => {
      const state = controllerRef.current.state;
      return conversationCopyFlightRef.current === operation && !operation.abort.signal.aborted
        && conversationCopyOwnerEpochRef.current === ownerEpoch
        && rewindEpochRef.current === documentEpoch
        && timelineResourceOwnerRef.current === timelineResourceOwnerKey
        && activeSessionIdRef.current === sourceSessionId
        && paneRef.current?.isConnected === true && paneRef.current.ownerDocument === sourceDocument
        && sourceDocument.defaultView?.document === sourceDocument
        && state.ready && state.connectionState === "connected"
        && state.snapshot.generation === sourceSnapshotGeneration
        && state.navigationRevision === sourceNavigationRevision
        && state.activeProfile?.id === sourceProfileId && state.activeProfile?.serverId === sourceServerId
        && state.snapshot.sessions.find((candidate) => candidate.id === sourceSessionId)?.generation === sourceGeneration
        && controllerRef.current.loadSessionTimelinePage === sourceController.loadSessionTimelinePage;
    };
    const feedback = (phase: ConversationCopyFeedback["phase"]): void => {
      if (isCurrent()) setConversationCopyFeedback({ sessionId: sourceSessionId, ownerEpoch, documentEpoch, phase });
    };
    feedback("busy");
    void (async () => {
      try {
        const markdown = await collectConversationMarkdown(sourceSessionId, sourceController.loadSessionTimelinePage, isCurrent, {
          user: t("timeline.you"), assistant: t("timeline.agent")
        });
        if (!isCurrent()) return;
        if (markdown === undefined) { feedback("empty"); return; }
        try {
          await writeClipboardText(markdown, { ownerDocument: sourceDocument, signal: operation.abort.signal });
        } catch { feedback("clipboard-failed"); return; }
        feedback("copied");
      } catch (error) {
        if (!isCurrent()) return;
        feedback(error instanceof ConversationMarkdownError && error.reason !== "stale" ? error.reason : "read-failed");
      } finally {
        if (conversationCopyFlightRef.current === operation) conversationCopyFlightRef.current = undefined;
      }
    })();
  };
  const gamepadConnected = controller.state.ready && controller.state.connectionState === "connected";
  useAppShortcut("copy-conversation-markdown", controller.state.preferences.appShortcutOverrides, () => {
    const doc = paneRef.current?.ownerDocument;
    if (!gamepadConnected || doc === undefined || doc.body.classList.contains("modal-open")
      || currentGamepadTaskRoot(doc) !== paneRef.current) return false;
    copyConversationMarkdown();
    return true;
  }, { stopImmediate: true });
  useGamepadActions(paneRef, `${timelineResourceOwnerKey}:${session.generation}`, "session", {
    "scroll-bottom": () => setFollowLatestSignal((current) => current + 1),
    ...(gamepadConnected ? {
      stop: stopRun,
      ...(reviewReadOnly ? {} : {
        "toggle-plan": () => { if (canSetPlanMode) gamepadSettingAction("plan", () => controller.setPlanMode(session.id, !session.planMode)); },
        "toggle-fast": () => changeGamepadModelSetting("fast"),
        "effort-increase": () => changeGamepadModelSetting("increase"),
        "effort-decrease": () => changeGamepadModelSetting("decrease"),
        "toggle-pin": onPin ?? (() => runAction(`pin:${session.id}`, () => controller.pinSession(session.id, !session.pinned))),
        ...(onArchive === undefined ? {} : { "archive-task": onArchive }),
        ...(onDelete === undefined ? {} : { "delete-task": onDelete }),
        ...(onManageTaskTags === undefined ? {} : { "edit-task-tags": onManageTaskTags }),
        "open-model-picker": () => {
          paneRef.current?.querySelector<HTMLButtonElement>(".model-picker-trigger")?.click();
        },
        "fork-task": () => {
          const source = [...visibleTimeline].reverse().find(canForkTimelineItem);
          if (source !== undefined) forkFromMessage(source);
        }
      }),
      ...(onCopyTaskLink === undefined ? {} : { "copy-task-link": onCopyTaskLink }),
      "copy-conversation-markdown": copyConversationMarkdown
    } : {})
  });

  const pickerRuntime = modelRuntimeControl?.sessionId === session.id && modelRuntimeControl.ownerKey === providerGroupOwnerKey
    ? modelRuntimeControl.control : undefined;
  const failedModelSwitch = !guest && !reviewReadOnly && !nativeRuntimeLocked && !session.archived
    && controller.withdrawFailedModelSwitch && pickerRuntime?.pending && pickerRuntime.pendingGeneration === pickerRuntime.generation
    ? pickerRuntime.failedModelSwitchToken : undefined;
  const runtimeSelection = (failedModelSwitch ? undefined : pickerRuntime?.pending) ?? pickerRuntime?.effective;
  const refreshPickerRuntime = async (loadGroups: boolean): Promise<void> => {
    const control = await controller.getSessionRuntimeControl?.(session.id);
    if (!control || providerGroupOwnerRef.current !== providerGroupOwnerKey) return;
    showRuntimeControl(control);
    if (loadGroups && control.taskModelGroupSelectionAvailable && taskModelsApi?.applySelection) {
      const result = await taskModelsApi.list(undefined, false, true);
      const config = selectableTaskModelGroupConfig(result);
      if (providerGroupOwnerRef.current === providerGroupOwnerKey) setTaskModelGroupCatalog(config
        ? { ownerKey: providerGroupOwnerKey, runtimeGeneration: control.generation, config, quotas: result.quotas } : undefined);
    }
  };
  const quotaLabels = useSubscriptionQuotas(controller.state.connectionState === "connected" ? taskModelGroupCatalog?.quotas : undefined, controller.state.effectiveLocale);
  const pickerGroups = pickerRuntime?.taskModelGroupSelectionAvailable && taskModelsApi?.applySelection
    && taskModelGroupCatalog?.ownerKey === providerGroupOwnerKey && taskModelGroupCatalog.runtimeGeneration === pickerRuntime.generation
    ? { choices: taskModelGroupCatalog.config.groups.map(group => ({ id: group.groupId, name: group.name, quotaLabel: quotaLabels.get(group.groupId) })), selectedId: pickerRuntime.taskModelGroupId,
        revision: taskModelGroupCatalog.config.revision,
      select: async (groupId: string) => {
        if (providerGroupOwnerRef.current !== providerGroupOwnerKey) throw new Error("The task changed.");
        await taskModelsApi.applySelection!({ sessionId: session.id, sessionGeneration: session.generation,
          runtimeGeneration: pickerRuntime.generation, groupId, expectedRevision: taskModelGroupCatalog.config.revision });
        await refreshPickerRuntime(false);
      } } : undefined;
  const unifiedSessionModels = !guest && controller.setRuntimeModel ? controller.state.snapshot.models.filter(model =>
    controller.state.snapshot.backends.some(candidate => candidate.id === model.backendId
      && candidate.capabilities.get("input.text")?.supported && candidate.capabilities.get("model.switch")?.supported)
    && controller.state.snapshot.settings.backendSettings.find(setting => setting.backendId === model.backendId)?.enabled !== false)
    : backendModels;
  const scopedSessionModels = session.modelOptions?.map(model => {
    const route = backendModels.find(candidate => candidate.backendId === model.backendId
      && candidate.providerId === model.providerId && candidate.modelId === model.modelId);
    return { ...model, routingEnabled: route?.routingEnabled ?? model.routingEnabled,
      ownerWorkingContextTokens: route?.ownerWorkingContextTokens };
  });
  const switchFrom = pickerRuntime?.effective ?? session.model;
  const pickerModels = scopedSessionModels === undefined ? unifiedSessionModels
    : [...scopedSessionModels, ...unifiedSessionModels.filter(model => model.backendId !== session.backendId)];
  const composerControls = partnerRuntimeLocked ? undefined : (
    <div className="composer__controls" aria-label={t("session.controls")}>
      {localAppToolPolicy !== undefined ? (
        <Pill tone="neutral" className="control-chip" data-local-app-tool-policy={localAppToolPolicy}>
          {t(localAppToolPolicy === "native" ? "localAgent.nativePermissions" : "localAgent.clientPermissions")}
        </Pill>
      ) : canSetPermission && <PermissionSelector
        value={session.permissionMode}
        modes={allowedPermissions}
        onChange={setPermission}
        t={t}
      />}
      {canSetPlanMode && <button className={cx("control-toggle", session.planMode && "is-active")} type="button" aria-pressed={session.planMode} onClick={() => runAction("plan", () => controller.setPlanMode(session.id, !session.planMode))}><Sparkles aria-hidden="true" />{t("controls.plan")}</button>}
      <div className="control-chip" title={t("controls.backend")}><Bot aria-hidden="true" /><span>{backend?.name ?? session.backendId}</span></div>
      {session.model !== undefined && !canSwitchModel && !canSetEffort && !canSetFast && (
        <div className="control-select"><span className="sr-only">{t("controls.model")}</span><strong>{session.model.name}</strong><small>{session.model.providerName}</small></div>
      )}
      {(canSwitchModel || ((canSetEffort || canSetFast) && session.model !== undefined)) && <ModelPicker
        className="control-select"
        models={canSwitchModel ? pickerModels : session.model === undefined ? [] : [session.model]}
        ownerId={modelPreferenceOwnerId(controller.state.activeProfile?.serverId)}
        favoriteSettings={controller.state.snapshot.settings.modelFavorites}
        providerOrder={guest ? undefined : controller.state.snapshot.settings.providerOrder?.keys}
        onMutateFavorite={guest ? undefined : controller.updateModelFavorites}
        value={runtimeSelection ? { backendId: runtimeSelection.backendId, providerId: runtimeSelection.providerId,
          modelId: runtimeSelection.modelId, effort: runtimeSelection.effort, fastMode: decodeModelSpeed(runtimeSelection) }
          : session.model === undefined ? undefined : {
          backendId: session.backendId,
          providerId: session.model.providerId,
          modelId: session.model.modelId,
          ...(session.effort === undefined ? {} : { effort: session.effort }),
          fastMode: session.fastMode
        }}
        effortEnabled={!!controller.setRuntimeModel || canSetEffort}
        fastEnabled={!!controller.setRuntimeModel || canSetFast}
        useMorphPopover
        retainCurrentSource
        onSelectionFocus={(canRestoreFocus) => {
          const canFocusThisTask = () => activeSessionIdRef.current === session.id && canRestoreFocus();
          setComposerFocusRequest(() => canFocusThisTask);
        }}
        t={t}
        providerGroupUsage={providerGroupUsage}
        switchContext={!guest && switchFrom && session.context ? {
          backendId: session.backendId, providerId: switchFrom.providerId, modelId: switchFrom.modelId,
          usedTokens: session.context.usedTokens, contextWindow: session.context.contextWindow
        } : undefined}
        taskGroups={pickerGroups}
        onOpen={() => Promise.allSettled([controller.refreshProviderModels(session.backendId, undefined, true), refreshTaskProviderGroupUsage(),
          refreshPickerRuntime(true)]).then(() => undefined)}
        onConnectSource={guest ? undefined : (destination = "#/settings/providers") => { window.location.hash = destination; }}
        onSelect={async (selection) => {
          if (selection === undefined) return;
          const model = unifiedSessionModels.find((candidate) => candidate.backendId === selection.backendId
            && candidate.providerId === selection.providerId && candidate.modelId === selection.modelId);
          if (!model?.available) throw new Error("The model source is no longer available.");
          const defaultOwnerId = modelPreferenceOwnerId(controller.state.activeProfile?.serverId);
          if (!guest && controller.setRuntimeModel) {
            const resolvedFast = resolveModelSpeed(model, selection.fastMode);
            const resolvedEffort = selection.effort !== undefined && model.efforts.includes(selection.effort) ? selection.effort : "";
            await controller.setRuntimeModel(session.id, { backendId: model.backendId, providerId: model.providerId,
              modelId: model.modelId, effort: selection.effort, fastMode: resolvedFast });
            await refreshPickerRuntime(false);
            void writeBackAppDefaultModel(controller, defaultOwnerId, {
              backendId: model.backendId, providerId: model.providerId, modelId: model.modelId,
              effort: resolvedEffort, fastMode: resolvedFast
            }, { sessionId: session.id });
            return;
          }
          const resolvedEffort = canSetEffort && selection.effort !== undefined && model.efforts.includes(selection.effort)
            ? selection.effort
            : undefined;
          const resolvedFast = resolveModelSpeed(model, selection.fastMode, canSetFast);
          await controller.setModel(
            session.id,
            model.providerId,
            model.modelId,
            resolvedEffort,
            resolvedFast
          );
          if (!guest) {
            void writeBackAppDefaultModel(controller, defaultOwnerId, {
              backendId: model.backendId, providerId: model.providerId, modelId: model.modelId,
              effort: resolvedEffort ?? "", fastMode: resolvedFast
            }, { sessionId: session.id });
          }
        }}
      />}
      {failedModelSwitch && pickerRuntime ? <>
        <span role="status">{t("controls.modelUsageUnknown")}</span>
        <button type="button" className="control-toggle" disabled={withdrawingModelSwitch === failedModelSwitch}
          onClick={() => runAction("withdraw-model-switch", async () => {
            if (providerGroupOwnerRef.current !== providerGroupOwnerKey) return;
            setWithdrawingModelSwitch(failedModelSwitch);
            try {
              await controller.withdrawFailedModelSwitch!(session.id, pickerRuntime.generation, failedModelSwitch);
            } finally {
              if (providerGroupOwnerRef.current === providerGroupOwnerKey) {
                setWithdrawingModelSwitch(undefined);
                await refreshPickerRuntime(false).catch(() => undefined);
              }
            }
          })}>{t("controls.keepCurrentModel")}</button>
      </> : pickerRuntime?.pending && !pickerRuntime.failedModelSwitchToken && <Pill>{t("taskSharing.pending")}</Pill>}
    </div>
  );

  return (
    <DesktopMessageReadAloudProvider controller={controller} session={session} items={visibleTimeline}
      enabled={!guest && !reviewReadOnly && !immutableRuntime && !session.archived}>
    <main ref={paneRef} className={cx("session-pane", presentation === "filesRail" && "session-pane--files-rail")} data-input-session-id={session.id} data-input-session-generation={session.generation.toString()} data-input-session-state={session.state} aria-label={session.name} onKeyDownCapture={(event) => {
      const modalOpen = document.body.classList.contains("modal-open");
      const retryEscapeInput: RetryEscapeInput = {
        key: event.key,
        repeat: event.repeat,
        isComposing: event.nativeEvent.isComposing,
        defaultPrevented: event.defaultPrevented,
        modalOpen,
        target: retryEscapeTarget(event.target)
      };
      const retryEscape = resolveRetryEscapeIntent(retryEscapeInput, {
        sessionState: session.state,
        ...(session.activeRunId === undefined ? {} : { activeRunId: session.activeRunId }),
        ...(activeRetry === undefined ? {} : { retry: activeRetry }),
        canAbortRetry,
        canAbortRun: canAbort
      });
      if (retryEscape !== null) {
        const sourceSessionId = session.id;
        const latestControllerState = controllerRef.current.state;
        const latestSnapshot = latestControllerState.snapshot;
        const latestSession = latestSnapshot.sessions.find((candidate) => candidate.id === sourceSessionId);
        const latestBackend = latestSession === undefined ? undefined : latestSnapshot.backends.find((candidate) => candidate.id === latestSession.backendId);
        const latestTimeline = latestSnapshot.timelineBySession.get(sourceSessionId) ?? [];
        const latestRetry = latestSession === undefined ? undefined : resolveActiveRetry(latestTimeline, latestSession);
        const routeStillCurrent = sessionRouteIsCurrent(latestControllerState.route, sourceSessionId);
        const freshIntent = latestSession === undefined ? null : resolveRetryEscapeIntent(retryEscapeInput, {
          sessionState: latestSession.state,
          ...(latestSession.activeRunId === undefined ? {} : { activeRunId: latestSession.activeRunId }),
          ...(latestRetry === undefined ? {} : { retry: latestRetry }),
          canAbortRetry: latestBackend?.capabilities.get("context.auto_retry")?.supported === true,
          canAbortRun: latestBackend?.capabilities.get("turn.abort")?.supported === true
        });
        if (
          !routeStillCurrent ||
          activeSessionIdRef.current !== sourceSessionId ||
          latestSession?.activeRunId !== retryEscape.runId ||
          freshIntent?.runId !== retryEscape.runId ||
          freshIntent?.kind !== retryEscape.kind
        ) return;
        event.preventDefault();
        event.stopPropagation();
        stopRun();
        return;
      }
    }}>
      <ExtensionHostUiScope statusBar controller={controller} session={session} t={t} enabled={!reviewReadOnly && !guest && !session.pairedWorkerOrigin
        && !session.derivationOrigin?.sideChat && !currentShareSelection && presentation === "standard"}>
      {presentation !== "filesRail" && <PartnerConversationHeader session={session} navigationOpen={navigationOpen} onOpenNavigation={onOpenNavigation} t={t}><header className="session-header">
        <div className="session-header__leading">
          {!navigationOpen && <IconButton className="mobile-panel-toggle" label={t("a11y.openNavigation")} onClick={onOpenNavigation}><Menu aria-hidden="true" /></IconButton>}
          <div className="session-heading">
            <div className="breadcrumbs"><ExtensionWorkspaceMenu t={t} workingDir={workspace?.trusted && !workspace.remoteWorkspace ? workspace.serverPath : undefined}>
              {navigationProjectName}
            </ExtensionWorkspaceMenu><span aria-hidden="true">/</span><button type="button" disabled={guest} onClick={onRename}>{session.name}</button><TaskTagDots tags={session.taskTags} t={t} /></div>
            {!guest && <PairedWorkerOriginMark origin={session.pairedWorkerOrigin} t={t} />}
            {!reviewReadOnly && !currentShareSelection && presentation === "standard" && <SessionWorktreeStorage
              controller={controller} session={session} target={target} workspace={workspace}
              archiveBlocked={running || !!session.compacting || !!session.activeRunId || !!backgroundTaskIds.length || movingSessionProject}
              onArchive={onArchive} t={t} />}
            <div className="session-heading__status"><StatusDot state={session.state === "retrying" ? "running" : session.state} label={session.state === "retrying" ? "running" : session.state} /><span>{sessionStateLabel(session.state, t)}</span>{displayBranch !== undefined && <Pill className="session-heading__branch" title={t("codeHost.branchBadge", { branch: displayBranch })} aria-label={t("codeHost.branchBadge", { branch: displayBranch })}><GitBranch aria-hidden="true" />{displayBranch}</Pill>}{session.nativeLeafId !== undefined && <Pill><GitBranch aria-hidden="true" />{shortId(session.nativeLeafId)}</Pill>}</div>
          </div>
        </div>
        <div className="session-header__actions">
          {!guest && !reviewReadOnly && !session.archived && !session.pairedWorkerOrigin && !session.collaborationWorker
            && !currentShareSelection && !session.derivationOrigin?.sideChat && !session.remoteWorkspace && presentation === "standard"
            && controller.state.connectionState === "connected" && <TaskLiveScreens
              key={`${timelineResourceOwnerKey}:${controller.state.connectionGeneration}:${session.id}:${session.generation}`}
              sessionId={session.id} generation={session.generation} read={controller.extensionCardApi}
              extensions={controller.state.snapshot.extensions} t={t} />}
          <ExtensionHostUiSlot position="window.titlebar" t={t} />
          <ExtensionHostUiSlot position="session.header" t={t} />
          {canStop && running && session.activeRunId !== undefined && <Button className="session-header__abort" tone="danger" disabled={stopInFlight} onClick={stopRun}><CircleStop aria-hidden="true" />{t("controls.abort")}</Button>}
          {!reviewReadOnly && session.state === "error" && session.retryRunId !== undefined && <Button onClick={() => runAction("retry", () => controller.retry(session.retryRunId as string))}><RotateCcw aria-hidden="true" />{t(session.continueWithoutMedia ? "errorTail.continueWithoutMedia" : "common.retry")}</Button>}
          {!guest && !reviewReadOnly && !session.archived && !session.pairedWorkerOrigin && !currentShareSelection && !session.derivationOrigin?.sideChat
            && controller.state.connectionState === "connected" && <TaskShortcutMenu
              key={`${timelineResourceOwnerKey}:${controller.state.connectionGeneration}:${session.generation}`}
              sessionId={session.id} read={controller.extensionCardApi} timeline={timeline}
              catalogRevision={controller.state.snapshot.extensionCatalogRevision} runAction={runAction} t={t} />}
          {!guest && !session.pairedWorkerOrigin && controller.state.connectionState === "connected" && <IconButton
            buttonRef={collaborationButtonRef}
            label={t("collaboration.open")}
            aria-expanded={collaborationOpen}
            onClick={() => setCollaborationOpen((current) => !current)}
          ><UsersRound aria-hidden="true" /></IconButton>}
          {!guest && !reviewReadOnly && !session.archived && !session.derivationOrigin?.sideChat
            && controller.state.connectionState === "connected" && controller.getSessionCodeHostReferences && controller.setSessionCodeHostReferences
            && <SessionPullRequestAssociations key={`${controller.state.connectionGeneration}:${session.id}:${session.generation}`}
              sessionId={session.id} generation={session.generation} read={controller.getSessionCodeHostReferences}
              write={controller.setSessionCodeHostReferences} t={t} />}
          <SessionHeaderActionsMenu
            guestOnly={guest}
            onLeaveSharing={guest ? onArchive : undefined}
            onSharing={!guest && controller.taskSharing !== undefined ? () => setSharingOpen(true) : undefined}
            memorySearch={memorySearchOwner ? { label: memorySearchLabels(controller.state.effectiveLocale === "zh-CN").title,
              open: () => setMemorySearch({ owner: memorySearchOwner, api: controller.savedMemoryApi!() }) } : undefined}
            session={session}
            projectTargets={sessionProjectTargets}
            movingProject={movingSessionProject}
            t={t}
            onRename={onRename}
            taskTags={controller.state.snapshot.taskTags}
            onToggleTaskTag={(tagId, attached) => runAction(
              `task-tag:${session.id}:${tagId}:${attached ? "attach" : "detach"}`,
              () => controller.setSessionTaskTags(session.id, [session.id], [tagId], attached)
            )}
            onManageTaskTags={onManageTaskTags}
            onPin={onPin ?? (() => runAction(`pin:${session.id}`, () => controller.pinSession(session.id, !session.pinned)))}
            onArchive={onArchive}
            onPrefetchRemoval={onPrefetchRemoval}
            onDelete={onDelete}
            onMoveSessionProject={onMoveSessionProject}
            onCopyToAnotherNode={!reviewReadOnly ? onCopyToAnotherNode : undefined}
            onOpenProjectSettings={!reviewReadOnly ? onOpenProjectSettings : undefined}
            onCopyTaskLink={onCopyTaskLink}
            onCopyConversationMarkdown={gamepadConnected ? copyConversationMarkdown : undefined}
            onExportPortableSession={canExportPortable ? onExportPortableSession : undefined}
            exportHtmlPending={exportDownload.pending}
            onExportHtml={canExport ? (ownerDocument) => exportDownload.run(ownerDocument, (context) => controller.exportSession(session.id, context)) : undefined}
            onClone={canClone ? () => runAction(`clone:${session.id}`, async () => {
              const actionOwner = beginDerivedTaskAction();
              const cloneSession = controller.cloneSession;
              const navigate = controller.navigate;
              try {
                const sourceMessage = latestDerivationSourceMessage(
                  controller.state.snapshot.timelineBySession.get(session.id) ?? visibleTimeline
                );
                const sessionId = await cloneSession(
                  session.id,
                  t("session.cloneSuffix", { name: session.name }),
                  sourceMessage
                );
                if (actionOwner.isCurrent()) navigate({ kind: "session", sessionId });
              } catch (error) {
                if (actionOwner.isCurrent()) throw error;
              }
            }) : undefined}
            onLearnFromSession={!reviewReadOnly && controller.state.connectionState === "connected" ? () => runAction(`learn:${session.id}`, async () => {
              const actionOwner = beginDerivedTaskAction();
              const startSkillLearning = controller.startSkillLearning;
              const navigate = controller.navigate;
              try {
                const result = await startSkillLearning({
                  requestId: randomUuid(),
                  targetId: session.targetId,
                  sourceSessionId: session.id,
                  instruction: ""
                });
                if (!actionOwner.isCurrent()) return;
                const run = requireStartedSkillLearningRun(result, {
                  backendId: session.backendId,
                  targetId: session.targetId,
                  source: { kind: "session", sessionId: session.id }
                });
                if (actionOwner.isCurrent()) navigate({ kind: "session", sessionId: run.distillationSessionId });
              } catch (error) {
                if (actionOwner.isCurrent()) throw error;
              }
            }) : undefined}
            onSplitSession={onSplitSession}
            onStartSideChat={canOpenSideChat ? () => openSideChat() : undefined}
            sideChats={controller.state.snapshot.sessions.filter((child) => child.derivationOrigin?.sideChat
              && child.derivationOrigin.sourceSessionId === session.id)}
            onSelectSideChat={(childId) => onSideChatOpened === undefined
              ? controller.navigate({ kind: "session", sessionId: childId }) : onSideChatOpened(session.id, childId)}
            onOpenSessionWindow={onOpenSessionWindow}
            reportFeedback={!onProductFeedback || guest || reviewReadOnly ? undefined : {
              label: controller.state.effectiveLocale === "zh-CN" ? "反馈此任务" : "Send feedback about this task", open: onProductFeedback
            }}
            codeHostLoginOwner={canSignInToCodeHost ? {
              profileId: codeHostProfile.id, serverId: codeHostProfile.serverId, connectionGeneration: controller.state.connectionGeneration,
              sessionId: session.id, targetId: session.targetId, generation: session.generation
            } : undefined}
            onOpenCodeHostPullRequest={(url) => runAction(
              `open-code-host-pull-request:${session.id}`,
              () => openCodeHostPullRequestExternal(controller, session.id, url)
            )}
          />
          {!reviewReadOnly && inspectorAvailable && !inspectorOpen && <IconButton label={t("a11y.openInspector")} onClick={onOpenInspector}><PanelRight aria-hidden="true" /></IconButton>}
        </div>
      </header></PartnerConversationHeader>}

      {session.worktree?.checkoutPending && session.worktree.state === "active" && <div className="session-worktree-warning" role="status">
        <GitBranch aria-hidden="true" /><span><strong>{t("worktreeBar.pinnedTitle", { commit: session.worktree.sourceCommit.slice(0, 10) })}</strong>
          <small>{t("worktreeBar.pinnedHint")}</small></span>
      </div>}
      {session.worktree?.state === "preserved" && <div className="session-worktree-warning" role="alert"><GitBranch aria-hidden="true" /><span><strong>{t("worktree.preservedTitle")}</strong><small>{t("worktree.preservedDescription", { branch: session.worktree.branch })}</small></span></div>}
      {!guest && !reviewReadOnly && <PortableReplacementCleanupNotice controller={controller} sessionId={session.id} t={t} />}

      <CollaborationGoalPanel
        controller={controller}
        session={session}
        timeline={visibleTimeline}
        models={models}
        locale={controller.state.effectiveLocale}
        ownerKey={collaborationOwnerKey}
        open={collaborationOpen && !guest && !session.pairedWorkerOrigin && presentation !== "filesRail" && controller.state.connectionState === "connected"}
        readOnly={reviewReadOnly}
        onClose={() => {
          setCollaborationOpen(false);
          collaborationButtonRef.current?.focus({ preventScroll: true });
        }}
        t={t}
      />

      <ExtensionStatuses statuses={extensionStatuses} />
      <div className="extension-host-statusbar">
        <ExtensionHostUiSlot position="statusbar" t={t} />
        <ExtensionHostUiSlot position="statusbar.trailing" t={t} />
      </div>

      {derivationOrigin?.sideChat === true && <div className="session-schedule-notice" role="note">
        <span>{t("session.sideChatContext")}</span>
        {session.worktree === undefined && <span>{t("session.sideChatReadOnly")}</span>}
        {derivationOrigin.sourceSessionAvailable && <Button onClick={() => controller.navigate({ kind: "session", sessionId: derivationOrigin.sourceSessionId })}>{t("session.sideChatReturn")}</Button>}
      </div>}
      {(recoveryStatus === "pending" || recoveryStatus === "blocked") && !messageRewind && <div className="session-schedule-notice" role="status">
        <span>{t(recoveryStatus === "pending" ? "timeline.historyRewindPending" : "timeline.historyRewindStorage")}</span>
        <Button onClick={() => setRewindCheck(value => value + 1)}>{t("timeline.checkRewind")}</Button>
      </div>}
      {recoveryStatus === "rejected" && !messageRewind && <div className="session-schedule-notice" role="alert">
        <span>{t("timeline.rewindFailed")}</span>
        <Button onClick={() => setRewindRecovery(current => current === rewindRecovery
          ? { owner: rewindOwner, receipts: rewindReceipts, status: "ready" } : current)}>{t("common.dismiss")}</Button>
      </div>}
      {sideChatRecoveryLoadError !== undefined && <div className="session-schedule-notice" role="alert"><span>{sideChatRecoveryLoadError}</span>
        <Button onClick={() => setSideChatRecoveryReload(value => value + 1)}>{t("common.retry")}</Button></div>}
      {sideChatRecovery !== undefined && sideChatRecovery.record.sourceSessionId === session.id && <div className="session-schedule-notice" role="status">
        <span>{sideChatRecovery.error ?? t(sideChatRecovery.state === "existing" ? "session.sideChatExistingDraft"
          : retiredSideChat ? "session.sideChatSourceChanged" : "session.sideChatCheckOriginal")}</span>
        <Button disabled={sideChatRecovery.state === "working"} onClick={() => checkSideChatRecovery()}>{t("session.sideChatCheck")}</Button>
        {sideChatRecovery.state === "existing" && <Button onClick={() => checkSideChatRecovery("append")}>{t("session.sideChatInsertQuote")}</Button>}
        {sideChatRecovery.state === "pending" && !retiredSideChat && <Button onClick={() => checkSideChatRecovery("retry")}>{t("session.sideChatRetryOriginal")}</Button>}
        {sideChatRecovery.state === "failed" && sideChatRecovery.canStartAgain && (retiredSideChat
          ? <Button onClick={() => checkSideChatRecovery("clear")}>{t("session.sideChatClearFailed")}</Button>
          : <Button onClick={() => checkSideChatRecovery("restart")}>{t("session.sideChatStartAgain")}</Button>)}
        {sideChatRecovery.record.quote !== undefined && <Button onClick={event => {
          const ownerDocument = event.currentTarget.ownerDocument, text = sideChatRecovery.record.quote!.text;
          runAction("side-chat-copy-quote", () => writeClipboardText(text, { ownerDocument, signal: new AbortController().signal }));
        }}>{t("session.sideChatCopyQuote")}</Button>}
      </div>}
      {exportDownload.failed && <p className="danger-text" role="alert">{t("portable.exportFailed")}</p>}
      <TaskSettingsLinkProvider controller={controller} session={session}
        blocked={guest || reviewReadOnly || !!currentShareSelection || !!session.pairedWorkerOrigin || !!session.remoteWorkspace}>
      <NativeTaskFileActionsProvider t={t} value={controller.state.ready && controller.state.connectionState === "connected" ? {
        copyFile: controller.copyArtifactFile,
        openFile: controller.openArtifactFile,
        openFileWithApplication: controller.openArtifactFileWithApplication,
        revealSource: controller.revealArtifactSource,
        ...(packageOwner && packageBackend ? {
          packageReview: { owner: packageOwner, controller, backend: packageBackend, runAction, sessionId: session.id, generation: session.generation }
        } : {})
      } : undefined}>
      <ExtensionMailReaderProvider controller={controller} sessionId={session.id} disabled={session.archived} readOnly={reviewReadOnly} t={t}><ExtensionCardTimelineProvider controller={controller} readOnly={reviewReadOnly || session.archived} cards={timelineWithPersonalReports.flatMap(item => item.extensionCard ? [item.extensionCard] : [])}><McpAppTimelineProvider controller={controller}><PersonalDevelopmentReportActions.Provider value={personalReportActions}><Timeline
        key={timelineResourceOwnerKey}
        workerDispatch={currentShareSelection ? undefined : workerDispatch}
        onOpenDispatchedWorker={sessionId => {
          const current = controllerRef.current;
          if (current.state.connectionGeneration === controller.state.connectionGeneration
            && current.state.connectionState === "connected" && current.state.sessionAccess?.role !== "guest"
            && activeSessionIdRef.current === session.id && sessionRouteIsCurrent(current.state.route, session.id)
            && current.state.snapshot.sessions.some(item => item.id === session.id && item.generation === session.generation)) {
            current.navigate({ kind: "session", sessionId });
          }
        }}
        memoryApi={!guest && !reviewReadOnly && !currentShareSelection && controller.state.connectionState === "connected"
          ? controller.savedMemoryApi : undefined}
        readRuntimeHandoff={!guest && !reviewReadOnly && !currentShareSelection && controller.state.connectionState === "connected"
          && controller.readRuntimeHandoff ? (eventId, signal) =>
            controller.readRuntimeHandoff?.(session.id, session.generation, eventId, signal) ?? Promise.resolve(undefined) : undefined}
        ownerKey={`${timelineResourceOwnerKey}:${session.generation}:${controller.state.connectionState}`}
        viewportOwnerKey={JSON.stringify([controller.state.activeProfile?.id, controller.state.activeProfile?.serverId, controller.state.activeProfile?.origin, session.id, String(session.generation)])}
        answerStateOwnerKey={JSON.stringify([controller.state.activeProfile?.id, controller.state.activeProfile?.serverId, controller.state.activeProfile?.origin, richAnswerSourceKey, session.id, session.createdAt])}
        onSendRichAnswer={canSendRichAnswer ? sendRichAnswer : undefined}
        onSendPartnerStarter={canSendPartnerStarter ? (text, eventId) => sendRichAnswer(text, eventId, eventId) : undefined}
        sessionId={session.id}
        scheduleProfile={controller.state.activeProfile === undefined ? undefined : { profileId: controller.state.activeProfile.id, serverId: controller.state.activeProfile.serverId }}
        sessionName={session.name}
        workspaceId={canOpenWorkspaceReferences && controller.state.connectionState === "connected" ? workspace?.id : undefined}
        workspacePathStyle={workspacePathStyleForRoot(workspace?.serverPath)}
        onReadArtifact={controller.state.connectionState === "connected" ? controller.readSessionArtifact : undefined}
        items={timelineWithPersonalReports}
        sessionActive={running}
        derivationOrigin={derivationOrigin}
        sessionCreatedAt={session.createdAt}
        onOpenDerivationOrigin={derivationOriginNavigation === undefined ? undefined : () => controller.navigate(derivationOriginNavigation)}
        messageNavRailEnabled={controller.state.preferences.messageNavRailEnabled}
        streamFadeEnabled={controller.state.preferences.streamFadeEnabled}
        composerSendShortcut={controller.state.preferences.composerSendShortcut}
        onOpenHttpLink={(url, options) => controller.openHttpLink(url, { ...options, sessionId: session.id })}
        onOpenWorkspaceHtml={workspace === undefined ? undefined : (path, options) => controller.openWorkspaceHtml(session.id, workspace.id, path, options)}
        onDownloadWorkspaceDirectory={downloadWorkspaceDirectory}
        onLoadWorkspaceAsset={canOpenWorkspaceReferences ? loadTimelineWorkspaceAsset : undefined}
        onWorkspaceImageToComposer={canAddWorkspaceImage ? addTimelineWorkspaceImage : undefined}
        subagentRuns={subagentRuns}
        subagentRunDetails={subagentRunDetails}
        onOpenSubagent={canListSubagents && inspectorAvailable ? onOpenSubagent : undefined}
        onStopSubagent={stopTimelineSubagent}
        onGetPartnerDelegation={controller.state.connectionState === "connected" ? controller.getPartnerDelegation : undefined}
        onCancelPartnerDelegation={controller.state.connectionState === "connected" && !reviewReadOnly ? controller.cancelPartnerDelegation : undefined}
        onOpenPartnerSession={(sessionId) => controller.navigate({ kind: "session", sessionId })}
        resolveTaskSender={resolveTaskSender}
        hasEarlier={timelineHasEarlier}
        unloadedGapBefore={timelineUnloadedGapBefore}
        historyLoading={timelineHistoryLoading}
        historyError={timelineHistoryError}
        historyOwnerKey={historyOwner}
        historyDeletion={!canRestoreDeletionReading || deletion === undefined || previousDeletionHistoryOwner === undefined ? undefined : {
          previousHistoryOwnerKey: previousDeletionHistoryOwner,
          deletedEventIds: deletion.eventIds,
          readNeighbor: readDeletionNeighbor
        }}
        onLoadEarlier={onLoadEarlierTimeline}
        onInlinePlanVisibilityChange={handleInlinePlanVisibilityChange}
        followLatestSignal={followLatestSignal}
        focusRequest={localTimelineFocusRequest ?? timelineFocusRequest}
        bottomInset={bottomInset}
        retryRunId={session.retryRunId}
        locale={controller.state.effectiveLocale}
        t={t}
        onArtifactUrl={controller.getArtifactUrl}
        onArtifactUrlRelease={controller.releaseArtifactUrl}
        onArtifactDownload={controller.downloadArtifact}
        onOpenGeneratedFile={!canOpenGeneratedFiles(backend, workspace) ? undefined : (workspaceId, relativePath) => {
          if (workspace?.id !== workspaceId) return;
          controller.navigate({ kind: "files", sessionId: session.id, file: relativePath });
        }}
        onOpenTurnReview={!canOpenExactTurnReview(backend, workspace, reviewReadOnly) ? undefined : onOpenTurnReview}
        onReobserveReview={(reviewRunId) => controller.reobserveReview(reviewRunId)}
        onAddMessageToComposer={canAddMessageReference ? addMessageToComposer : undefined}
        onAddSelectionToComposer={canAddMessageReference ? addSelectionToComposer : undefined}
        onAskSideChat={canOpenSideChat ? openSideChat : undefined}
        onForkMessage={canForkMessage || canForkHistory ? forkFromMessage : undefined}
        canForkMessage={canForkTimelineItem}
        forkingMessageId={forkingMessageId}
        shareSelection={currentShareSelection === undefined ? undefined : { selectedIds: currentShareSelection.selectedIds }}
        onStartShareSelection={startShareSelection}
        onToggleShareMessage={currentShareSelection === undefined ? undefined : toggleShareMessage}
        messageEdit={{ messageId: editableMessageId, stopRunning: editStopsRun,
          blockedReason: currentPendingMessageEdit !== undefined ? t("timeline.editResultUnknown")
            : messageActionsIdle ? undefined : t("timeline.editWaitForIdle"),
          begin: beginMessageEdit, submit: sendEditedMessage }}
        onPreviewMessageRewind={messageRewindSupported || session.historyRewindAllowed === true ? previewMessageRewind : undefined}
        canPreviewMessageRewind={canPreviewMessageRewind} rewindToStartSupported={rewindToStartSupported}
        onDeleteMessage={messageDeleteSupported ? openMessageDelete : undefined}
        messageDeleteBlockedReason={messageDeleteSupported ? messageDeleteBlockedReason : undefined}
        messageActionResetSignal={messageActionResetSignal}
        onRootChange={bindTimelineRoot}
        onWorkspaceRewind={reviewReadOnly || !canRewindFromTimeline(backend, workspace) ? undefined : (workspaceId, changeSetId) => runAction(`preview-rewind:${changeSetId}`, async () => {
          if (workspace?.id !== workspaceId) throw new Error("This workspace change no longer belongs to the active task.");
          const requestId = ++messageRewindRequestIdRef.current;
          const epoch = rewindEpochRef.current;
          const document = paneRef.current?.ownerDocument;
          const navigationRevision = controller.state.navigationRevision;
          const generation = session.generation;
          const preview = controller.previewWorkspaceRewind;
          const execute = controller.executeWorkspaceRewind;
          const isCurrent = () => messageRewindRequestIdRef.current === requestId && rewindEpochRef.current === epoch
            && paneRef.current?.isConnected === true && paneRef.current.ownerDocument === document
            && controllerRef.current.state.navigationRevision === navigationRevision
            && sessionRouteIsCurrent(controllerRef.current.state.route, session.id)
            && controllerRef.current.previewWorkspaceRewind === preview && controllerRef.current.executeWorkspaceRewind === execute
            && controllerRef.current.state.snapshot.sessions.find((candidate) => candidate.id === session.id)?.generation === generation;
          setDialogueOnlyRewind(false);
          const result = await preview(workspaceId, changeSetId);
          if (!isCurrent()) return;
          if (result.changeSetId !== changeSetId) throw new Error(t("timeline.rewindFilesUnavailable"));
          setRewindPreview({ ...result, workspaceId, execute, isCurrent });
        })}
        onRetry={reviewReadOnly || session.retryRunId === undefined ? undefined : (error) => { if (error.runId === session.retryRunId) runAction(`retry:${error.runId}`, () => controller.retry(error.runId as string)); }}
        recoveryContext={recoveryContext}
        onRecovery={(error, action) => {
          if (action.kind === "retry" && error.runId === session.retryRunId) {
            runAction(`retry:${error.runId}`, () => controller.retry(error.runId as string));
          } else if (action.kind === "wait") {
            const recoveryKey = `${session.id}:${error.runId ?? error.code}:${action.id}`;
            const abort = new AbortController();
            const work = recoveryFlightsRef.current.run(recoveryKey, async () => {
              recoveryWaitAbortsRef.current.set(recoveryKey, abort);
              try {
                const ready = await waitForRecoveryDelay(action.retryAfterMs, abort.signal);
                if (ready && controllerRef.current.state.connectionState !== "disconnected") await controllerRef.current.refresh();
              } finally {
                if (recoveryWaitAbortsRef.current.get(recoveryKey) === abort) recoveryWaitAbortsRef.current.delete(recoveryKey);
              }
            });
            if (work !== undefined) runAction(`wait-recovery:${recoveryKey}`, () => work);
          } else if (action.kind === "resnapshot") {
            runAction(`resnapshot:${session.id}`, controller.refresh);
          } else if (action.kind === "openSession" || action.kind === "resolveInteraction") {
            controller.navigate({ kind: "session", sessionId: session.id });
            void controller.setNavigationOpen(true);
          } else if (action.kind === "openDiagnostics" || action.kind === "reauthenticate") {
            window.location.hash = recoverySettingsHash(action.kind);
            void controller.setNavigationOpen(true);
          } else if (action.kind === "contactOwner" && canContactOwner) {
            window.location.hash = recoverySettingsHash(action.kind);
            void controller.setNavigationOpen(true);
          } else if (action.kind === "abort" && canAbort && error.runId === session.activeRunId) {
            runAction(`abort:${error.runId}`, () => controller.abort(error.runId as string));
          }
        }}
      />
      </PersonalDevelopmentReportActions.Provider></McpAppTimelineProvider></ExtensionCardTimelineProvider></ExtensionMailReaderProvider></NativeTaskFileActionsProvider>
      </TaskSettingsLinkProvider>
      <div ref={bottomOverlayRef} className="session-bottom-overlay">
      {!reviewReadOnly && <SessionScheduleNotice
        ownerId={controller.state.activeProfile?.serverId ?? controller.state.activeProfile?.id ?? "local"}
        profileId={controller.state.activeProfile?.id}
        serverId={controller.state.activeProfile?.serverId}
        sessionId={session.id}
        schedules={controller.state.snapshot.schedules}
        session={session}
        timeline={recoveryPresentationTimeline}
        hasErrorTail={errorTailProjection !== undefined}
        markRead={controller.markScheduleRunRead}
        t={t}
      />}
      <ExtensionWidgets widgets={extensionWidgets.filter((widget) => widget.placement === "aboveEditor")} label={t("a11y.extensionWidgets")} />
      <PinnedPlanPanel key={session.id} sessionId={session.id} items={recoveryPresentationTimeline} running={running} visible={interaction === undefined} inlinePlanVisibility={inlinePlanVisibility} t={t} />
      {errorTailProjection?.bannerVisible === true && <ErrorTailBanner
        item={errorTailProjection.item}
        inputDispatch={errorTailProjection.inputDispatch}
        actions={errorTailActions}
        usageLimitRecovery={guest || reviewReadOnly ? undefined : errorTailUsageLimitRecovery ?? undefined}
        modelGroupSwitch={modelGroupRecovery(errorTailProjection.item.failedInput?.runId ?? errorTailProjection.item.error?.runId)}
        actionFailure={errorTailActionFailure?.localKey === errorTailProjection.localKey ? errorTailActionFailure.message : undefined}
        t={t}
        onAction={handleErrorTailAction}
        onScheduleUsageRecovery={guest || reviewReadOnly ? undefined : hint => scheduleUsageLimitRecovery(errorTailProjection.item, hint)}
        onDismiss={canAcknowledgeSessionAttention ? handleErrorTailDismiss : undefined}
      />}
      {historyUsageLimitRecovery !== undefined && <div className="error-tail-region">
        <Button tone="ghost" onClick={() => scheduleUsageLimitRecovery(historyUsageLimitRecovery.item, historyUsageLimitRecovery.hint)}>
          <CalendarClock aria-hidden="true" />{t("errorTail.scheduleAfterReset")}
        </Button>
        {errorTailProjection?.bannerVisible !== true && modelGroupRecovery(historyUsageLimitRecovery.item.failedInput?.runId)}
      </div>}
      {historyPluginFailure && modelGroupRecovery(historyPluginFailure.failedInput?.runId)}
      {currentCompactFeedback !== undefined && !(currentCompactFeedback.phase === "busy" && activeCompaction !== undefined) && <CompactActionFeedback
        feedback={currentCompactFeedback}
        t={t}
        onDismiss={() => setCompactFeedback((current) => current?.sessionId === currentCompactFeedback.sessionId
          && current.epoch === currentCompactFeedback.epoch
          ? undefined
          : current)}
      />}
      {currentConversationCopyFeedback !== undefined && <div className="compact-feedback-region">
        <div className={cx("compact-action-feedback", currentConversationCopyFeedback.phase === "busy"
          ? "compact-action-feedback--busy" : conversationCopyFailed ? "compact-action-feedback--failure" : "compact-action-feedback--compacted")}
          role={conversationCopyFailed ? "alert" : "status"}
          aria-live={conversationCopyFailed ? "assertive" : "polite"}
          aria-atomic="true">
          {currentConversationCopyFeedback.phase === "busy" ? <LoaderCircle aria-hidden="true" />
            : conversationCopyFailed
              ? <AlertTriangle aria-hidden="true" /> : <Copy aria-hidden="true" />}
          <span>{t(`session.conversationCopy.${currentConversationCopyFeedback.phase}`)}</span>
          {currentConversationCopyFeedback.phase !== "busy" && <Button tone="ghost" onClick={() => setConversationCopyFeedback(undefined)}>{t("common.dismiss")}</Button>}
        </div>
      </div>}
      {activeCompaction !== undefined && <CompactionStatusIndicator compaction={activeCompaction} t={t} />}
      {activeRetry !== undefined && <RetryStatusIndicator retry={activeRetry} t={t} />}
      {!guest && !reviewReadOnly && controller.inputHandoff && <InputHandoffPanel api={controller.inputHandoff} sessionId={session.id} t={t}
        ownerKey={`${timelineResourceOwnerKey}:${controller.state.connectionGeneration}:${session.generation}`}
        viewer={{ deviceId: controller.state.activeProfile?.deviceId ?? null }} />}
      {interaction !== undefined && interaction.kind !== "plan" && partnerConversation?.kind === "partner" && <PartnerWorkingStatus
        controller={controller} session={session} backgroundTaskIds={backgroundTaskIds} waiting
        suppressed={reviewReadOnly || currentShareSelection !== undefined} t={t} />}
      <InteractionPromptHost
        enabled={presentation === "filesRail"}
        hasInteraction={interaction !== undefined}
        placeholder={presentation === "filesRail" ? <div className="interaction-files-rail-placeholder" role="status">{t("interaction.waitForReply")}</div> : undefined}
      >
        {guest && interaction !== undefined && !["permission", "question", "plan"].includes(interaction.kind)
          ? <div role="status" className="settings-card settings-card--content">{t("taskSharing.waitingHost")}</div>
          : <InteractionDialog key={interaction === undefined ? "interaction:none" : `${interaction.sessionId}:${interaction.id}`} controller={controller} interaction={interaction} workspaceRoot={workspace?.serverPath} remaining={remainingInteractions} inline t={t} runAction={runAction} />}
      </InteractionPromptHost>
      {!guest && <TaskActivityBanner sessionId={session.id} />}
      {!interaction && !guest && <ExtensionControlPrompt t={t} />}
      {currentPendingMessageEdit !== undefined && <div role="status">
        <span>{t("timeline.editResultUnknown")}</span>
        <Button disabled={controller.state.connectionState !== "connected"}
          onClick={() => runAction(`check-message-edit:${session.id}`, () => checkPendingMessageEdit(currentPendingMessageEdit))}>
          {t("timeline.checkEditResult")}
        </Button>
      </div>}
      {currentShareSelection !== undefined && <ShareSelectionBar ownerKey={`${timelineResourceOwnerKey}:${session.generation}`} sessionId={session.id} sessionName={session.name} messages={shareableMessages} selectedIds={currentShareSelection.selectedIds} locale={controller.state.effectiveLocale} t={t} getTimelineRoot={getTimelineRoot} onToggleAll={toggleAllShareMessages} onCancel={closeShareSelection} />}
      <ExtensionComposerLayer interaction={guest ? undefined : interaction} hidden={currentShareSelection !== undefined}>
        {objectiveReadable && <ObjectiveIndicator
          controller={controller}
          session={session}
          readOnly={!objectiveSupported}
          dialogRequest={activeObjectiveDialogRequest}
          onDialogRequestHandled={(requestId) => {
            if (requestId === undefined || activeObjectiveDialogRequest?.id !== requestId) return;
            const handoffId = activeObjectiveDialogRequest.handoffId;
            setObjectiveDialogRequest((current) => current?.id === requestId ? undefined : current);
            if (handoffId !== undefined) onObjectiveDialogHandoffHandled?.(handoffId);
          }}
          t={t}
        />}
<Composer canAddWholeMessageReference={canAddWholeMessageReference} runtimeCatalogPending={composerRuntimePending} artifacts={canListSessionArtifacts ? liveArtifacts : []} sessions={historicalSessionMentionCandidates} controller={controller} session={session} backend={backend} sessionUsage={effectiveSessionUsage} readOnly={reviewReadOnly} autoFocus={composerAutoFocus && presentation === "standard" && currentShareSelection === undefined} focusRequest={composerFocusRequest} queue={queue} queueControl={queueControl} workspace={workspace} extraDirectories={extraDirectories} resources={canListSessionResources ? liveResources : []} commands={canListRuntimeCommands ? liveCommands : []} messageHistory={messageHistory} controls={composerControls} runningStatus={partnerConversation !== undefined && partnerConversation.kind !== "task" ? <PartnerWorkingStatus controller={controller} session={session} backgroundTaskIds={backgroundTaskIds} suppressed={reviewReadOnly || currentShareSelection !== undefined} t={t} /> : <SessionRunningStatusBar session={session} items={recoveryPresentationTimeline} backgroundTaskIds={backgroundTaskIds} onLoadBackgroundTasks={(signal) => controller.listBackgroundTasks(session.id, signal)} canStopBackgroundTasks={canStopBackgroundTasks} backgroundStopping={backgroundStopping} backgroundStopError={backgroundStopError} suppressed={reviewReadOnly} t={t} onStopBackgroundTasks={stopAllBackgroundTasks} onCancelBackgroundTask={canStopBackgroundTasks ? (taskId) => { void controller.cancelBackgroundTask(session.id, taskId).catch(() => undefined); } : undefined} onOpenBackgroundTasks={onOpenInspector} />} messageMentionInsertion={composerMessageMentionInsertion} selectionQuoteInsertion={composerSelectionQuoteInsertion} attachmentInsertion={composerAttachmentInsertion} rewindDraftRef={rewindDraftRef} rewindDraftContinuation={rewindDraftContinuation} objectiveDialogHandoff={objectiveDialogHandoff} onObjectiveDialogHandoffRejected={onObjectiveDialogHandoffHandled} onDraftMutation={noteComposerDraftMutation} t={t} runAction={runAction} onLocalSend={(sourceSessionId) => { if (activeSessionIdRef.current === sourceSessionId) setFollowLatestSignal((current) => current + 1); }} onOpenObjective={objectiveSupported ? (onSaved, handoff) => {
          if (handoff !== undefined) {
            if (!objectiveDialogRequestMatchesOwner(handoff, controller, session)) {
              onObjectiveDialogHandoffHandled?.(handoff.id);
              return;
            }
            setObjectiveDialogRequest({ ...handoff, handoffId: handoff.id, onSaved });
            return;
          }
          const owner = objectiveDialogOwnerFence(controller, session);
          if (owner !== undefined) setObjectiveDialogRequest({ ...owner, id: ++objectiveDialogRequestIdRef.current, onSaved });
        } : undefined} onStop={canStop ? stopRun : undefined} stopInFlight={stopInFlight} onCompact={canRequestCompaction ? requestCompact : undefined} onJumpToMessage={requestLocalTimelineMessageFocus} />
      </ExtensionComposerLayer>
      <ExtensionWidgets widgets={extensionWidgets.filter((widget) => widget.placement === "belowEditor")} label={t("a11y.extensionWidgets")} />
      </div>

      {memorySearch && memorySearch.owner === memorySearchOwner && <MemorySearchDialog key={memorySearch.owner}
        sessionId={session.id} runtimeGeneration={session.generation} api={memorySearch.api}
        zh={controller.state.effectiveLocale === "zh-CN"} onClose={() => setMemorySearch(undefined)} />}
      <Modal open={!guest && sharingOpen} title={t("taskSharing.manage")} onClose={() => setSharingOpen(false)}>
        <TaskSharingSettings key={`${controller.state.activeProfile?.id}:${session.id}:${controller.state.connectionGeneration}`} controller={controller} t={t} sessionId={session.id} />
      </Modal>
      <Modal danger open={canSetPermission && permissionToConfirm !== undefined} title={t("permission.full")} description={t("permission.fullHelp")} size="small" onClose={() => setPermissionToConfirm(undefined)}>
        <div className="risk-confirmation">
          <div className="risk-confirmation__icon"><Shield aria-hidden="true" /></div>
          <p>{t("permission.fullHelp")}</p>
          <div className="modal__actions"><Button onClick={() => setPermissionToConfirm(undefined)}>{t("common.cancel")}</Button><Button tone="danger" onClick={() => { setPermissionToConfirm(undefined); if (canSetPermission) runAction("permission", () => controller.setPermission(session.id, "bypassPermissions")); }}>{t("common.enable")} {t("permission.full")}</Button></div>
        </div>
      </Modal>
      <MessageForkDialog
        key={currentMessageFork === undefined ? "message-fork:none" : `${currentMessageFork.sessionId}:${currentMessageFork.itemId}`}
        open={currentMessageFork !== undefined}
        checkOriginal={currentMessageFork?.original !== undefined}
        pending={currentMessageFork?.readingReceipt}
        nativeAvailable={canForkMessage && currentMessageFork?.nativeEntryId !== undefined}
        historyAvailable={canForkHistory && currentMessageFork?.historyAvailable === true}
        routes={currentMessageFork ? messageHistoryForkRoutes(controller.state.snapshot) : undefined}
        ownerId={modelPreferenceOwnerId(controller.state.activeProfile?.serverId)}
        readSourceModel={currentMessageFork?.retainedGeneration && controller.readHistoryForkSource
          ? async signal => {
            if (!currentMessageFork.isCurrent()) return undefined;
            const source = await controller.readHistoryForkSource?.({ sessionId: session.id, expectedGeneration: session.generation,
              eventId: currentMessageFork.eventId, messageId: currentMessageFork.messageId }, signal);
            return source && !signal.aborted && currentMessageFork.isCurrent()
              && currentHistoryForkTarget(controllerRef.current.state.snapshot, source) ? source : undefined;
          } : undefined}
        originalTarget={currentMessageFork?.original?.historyTarget}
        t={t}
        onClose={() => setMessageFork(undefined)}
        onConfirm={confirmMessageFork}
      />
      <MessageDeleteDialog
        key={currentMessageDelete === undefined ? "message-delete:none" : `${currentMessageDelete.sessionId}:${currentMessageDelete.eventId}`}
        item={currentMessageDelete?.item}
        busy={currentMessageDelete?.busy === true}
        blockedReason={currentMessageDelete === undefined ? undefined : messageDeleteBlockedReason}
        error={currentMessageDelete?.error}
        t={t}
        onClose={closeMessageDelete}
        onConfirm={confirmMessageDelete}
      />
      <Modal
        open={compactConfirmation !== undefined && compactConfirmation.request.sessionId === session.id}
        title={t("session.compactConfirmTitle")}
        description={compactConfirmation === undefined ? undefined : compactConfirmation.usage === undefined
          ? t("context.unavailable")
          : t("session.compactConfirmDescription", {
            used: formatTokenCount(compactConfirmation.usage.usedTokens),
            total: formatTokenCount(compactConfirmation.usage.contextWindow),
            percent: compactConfirmation.usage.percent
          })}
        size="small"
        className="compact-confirmation-modal"
        showClose={false}
        dismissOnBackdrop={false}
        initialFocus={() => paneRef.current?.querySelector<HTMLElement>("[data-compact-cancel='true']") ?? null}
        restoreFocusFallback={() => paneRef.current?.querySelector<HTMLElement>("button.context-capacity-ring--button:not(:disabled)")
          ?? paneRef.current?.querySelector<HTMLElement>("[data-composer-editor='true'] [contenteditable='true']")
          ?? null}
        onClose={releaseCompactConfirmation}
      >
        <div className="modal__actions compact-confirmation__actions">
          <Button data-compact-cancel="true" onClick={releaseCompactConfirmation}>{t("common.cancel")}</Button>
          <Button tone="primary" onClick={confirmCompact}>{t("session.compactConfirmAction")}</Button>
        </div>
      </Modal>
      <MessageRewindDialog
        key={messageRewind?.requestId ?? "message-rewind:none"}
        open={messageRewind !== undefined && messageRewind.sessionId === session.id}
        state={messageRewind ?? { loadingFiles: false }}
        t={t}
        onClose={() => closeMessageRewind(messageRewind?.requestId)}
        onDialogueOnly={() => rewindDialogue()}
        onDialogueAndFiles={() => rewindDialogue(true)}
        onFilesOnly={rewindFilesOnly}
      />
      <Modal open={rewindPreview !== undefined} title={t("workspace.previewTitle")} description={t("workspace.previewDescription")} size="large" onClose={() => setRewindPreview(undefined)}>
        {rewindPreview !== undefined && <div className="rewind-preview timeline-rewind-preview">
          <Pill tone={rewindPreview.safety === "blocked" ? "danger" : rewindPreview.safety === "requiresConfirmation" ? "warning" : "success"}>{rewindPreview.safety}</Pill>
          <p>{t("workspace.restoreCount", { count: rewindPreview.inversePaths.length })}</p>
          <RewindFilePaths preview={rewindPreview} t={t} />
          {rewindPreview.conflicts.length > 0 && <section><strong>{t("workspace.conflicts")}</strong><ul>{rewindPreview.conflicts.map((value) => <li key={value}>{value}</li>)}</ul></section>}
          {rewindPreview.gaps.length > 0 && <section><strong>{t("workspace.captureGaps")}</strong><ul>{rewindPreview.gaps.map((value) => <li key={value}>{value}</li>)}</ul></section>}
          {rewindPreview.dialogueOnlyAvailable && <label className="rewind-dialogue-only"><CheckboxControl checked={dialogueOnlyRewind} onChange={(event) => setDialogueOnlyRewind(event.target.checked)} /><span>{t("workspace.dialogueOnly")}</span></label>}
          <div className="modal__actions">
            <Button onClick={() => setRewindPreview(undefined)}>{t("common.cancel")}</Button>
            <Button tone={dialogueOnlyRewind ? "secondary" : "danger"}
              disabled={dialogueOnlyRewind ? !rewindPreview.dialogueOnlyAvailable : !canRestoreRewindFiles(rewindPreview)}
              onClick={() => {
                const preview = rewindPreview;
                setRewindPreview(undefined);
                runAction(`rewind:${preview.changeSetId}`, async () => {
                  if (!preview.isCurrent()) throw new Error(t("timeline.rewindStale"));
                  await preview.execute(preview.workspaceId, preview.id, preview.changeSetId, dialogueOnlyRewind);
                });
              }}>{dialogueOnlyRewind ? t("workspace.rewindDialogue") : t("workspace.restoreFiles")}</Button>
          </div>
        </div>}
      </Modal>
      </ExtensionHostUiScope>
    </main>
    </DesktopMessageReadAloudProvider>
  );
}

function plainMessageRewindDraftText(item: TimelineItemView): string | undefined {
  if (item.kind !== "user" || item.streaming === true || item.completionCursor === undefined || !item.sourceEventId
    || item.partnerPrivateOrigin !== undefined || item.sharedTaskAuthor !== undefined || item.automationOrigin !== undefined
    || item.inputDelivery === "scheduler"
    || item.replyQuote !== undefined || item.todoQuote !== undefined || item.quotesEncoded === true
    || (item.attachments?.length ?? 0) > 0 || (item.inputMentions?.length ?? 0) > 0
    || (item.mentionRanges?.length ?? 0) > 0 || (item.pastedTextRanges?.length ?? 0) > 0) return undefined;
  return item.text?.trim() ? item.text : undefined;
}

function CompactActionFeedback({ feedback, t, onDismiss }: {
  readonly feedback: CompactRequestFeedback;
  readonly t: Translator;
  readonly onDismiss: () => void;
}): JSX.Element {
  const message = feedback.phase === "busy"
    ? t("session.compactFeedbackBusy")
    : feedback.phase === "compacted"
      ? t("session.compactFeedbackCompacted")
      : feedback.phase === "noop"
        ? t("session.compactFeedbackNoOp")
        : t("session.compactFeedbackFailed");
  const icon = feedback.phase === "busy"
    ? <LoaderCircle aria-hidden="true" />
    : feedback.phase === "failure"
      ? <AlertTriangle aria-hidden="true" />
      : feedback.phase === "noop"
        ? <Gauge aria-hidden="true" />
        : <Sparkles aria-hidden="true" />;
  return (
    <div className="compact-feedback-region">
      <div
        className={cx("compact-action-feedback", `compact-action-feedback--${feedback.phase}`)}
        role={feedback.phase === "failure" ? "alert" : "status"}
        aria-live={feedback.phase === "failure" ? "assertive" : "polite"}
        aria-atomic="true"
      >
        {icon}
        <span>{message}</span>
        {feedback.phase !== "busy" && <Button tone="ghost" onClick={onDismiss}>{t("common.dismiss")}</Button>}
      </div>
    </div>
  );
}

export function ExtensionStatuses({ statuses }: { readonly statuses: readonly ExtensionStatusView[] }): JSX.Element | null {
  if (statuses.length === 0) return null;
  return (
    <div className="extension-statuses" role="status" aria-live="polite" aria-atomic="true">
      {statuses.map((status) => {
        const text = sanitizeExtensionStatusText(status.text);
        return (
          <span className="extension-status" key={status.key} data-status-key={status.key} title={text}>
            <span aria-hidden="true" className="extension-status__dot" />
            {text}
          </span>
        );
      })}
    </div>
  );
}

export function ExtensionWidgets({ widgets, label }: { readonly widgets: readonly ExtensionWidgetView[]; readonly label: string }): JSX.Element | null {
  if (widgets.length === 0) return null;
  const maximumVisibleLines = 10;
  return (
    <aside className="extension-widgets" aria-label={label} aria-live="polite">
      {widgets.map((widget) => (
        <section className="extension-widget" key={widget.key} data-widget-key={widget.key} aria-label={widget.key}>
          <div className="extension-widget__content">
            {widget.lines.slice(0, maximumVisibleLines).map((line, index) => <div key={`${widget.key}:${index}`}>{line || "\u00a0"}</div>)}
            {widget.lines.length > maximumVisibleLines && <div className="extension-widget__truncated">... (widget truncated)</div>}
          </div>
        </section>
      ))}
    </aside>
  );
}

function permissionModesForShortcut(backend: BackendView | undefined, target: TargetView | undefined, projectTrustRequired: boolean): readonly PermissionMode[] {
  const modes = advertisedPermissionModes(backend);
  return projectTrustRequired && target?.trusted !== true ? modes.filter((mode) => mode !== "bypassPermissions") : modes;
}

function canRewindFromTimeline(backend: BackendView | undefined, workspace: WorkspaceView | undefined): boolean {
  return workspace !== undefined && backend?.capabilities.get("workspace.rewind")?.supported === true;
}

export function canOpenGeneratedFiles(
  backend: Pick<BackendView, "capabilities"> | undefined,
  workspace: Pick<WorkspaceView, "id"> | undefined
): boolean {
  return workspace !== undefined && backend?.capabilities.get("workspace.generated_files")?.supported === true;
}

export function canOpenExactTurnReview(
  backend: Pick<BackendView, "capabilities"> | undefined,
  workspace: Pick<WorkspaceView, "id"> | undefined,
  reviewReadOnly: boolean
): boolean {
  return !reviewReadOnly && workspace !== undefined && backend?.capabilities.get("workspace.diff.sources")?.supported === true;
}

/** Chat remains the active task while embedded in Files mode. */
export function sessionRouteIsCurrent(route: AppRoute, sessionId: string): boolean {
  if (route.kind === "files") return route.sessionId === sessionId;
  return route.kind === "session" && (route.sessionId === undefined || route.sessionId === sessionId);
}

export function latestDerivationSourceMessage(
  items: readonly TimelineItemView[]
): { readonly messageId: string; readonly eventId: string } | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (
      item !== undefined
      && (item.kind === "user" || item.kind === "assistant")
      && item.streaming !== true
      && item.sourceEventId !== undefined
    ) {
      return { messageId: item.messageId ?? item.id, eventId: item.sourceEventId };
    }
  }
  return undefined;
}

function sameIds(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  return left.size === right.size && [...left].every((id) => right.has(id));
}

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable || target.closest("input, textarea, select, [contenteditable='true']") !== null);
}

function sessionStateLabel(state: SessionView["state"], t: Translator): string {
  if (state === "running") return t("session.running");
  if (state === "waiting") return t("session.waiting");
  if (state === "retrying") return t("session.running");
  if (state === "error") return t("session.error");
  if (state === "closed") return t("session.closed");
  return t("session.idle");
}

function retryEscapeTarget(target: EventTarget | null): RetryEscapeTarget {
  if (!(target instanceof Element)) return "other";
  // Composer owns its richer Escape stack (palette/queue/stop/shell) even when
  // focus is on one of its buttons rather than the editor itself.
  if (target.closest(".composer-stack") !== null) return "composer";
  if (
    target.closest("details[open], [aria-expanded='true']") !== null ||
    Boolean(target.closest(".pinned-plan-card")?.querySelector("[aria-expanded='true']"))
  ) return "disclosure";
  if (
    target.matches("textarea, input, select, [contenteditable='true'], [role='textbox']") ||
    target.closest("[contenteditable='true'], [role='textbox']") !== null
  ) return "editable";
  return "other";
}

function shortId(value: string): string {
  return value.length > 9 ? `${value.slice(0, 7)}…` : value;
}
