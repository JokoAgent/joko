import { createContext, isValidElement, memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ComponentProps, CSSProperties, JSX, ReactNode } from "react";
import { createPortal } from "react-dom";
import { isAcpMediaFailure, sessionHandoffDetails, sessionHandoffMessages as handoffMessages, sessionHandoffMetricsLabel, sessionImportBoundaryCopy, type RuntimeHandoffInspection } from "@joko/contracts";
import { partnerSessionTaskMessages, partnerSessionTaskReceiptLabel, type PartnerSessionTaskReceiptView } from "@joko/contracts";
import { taskMessageSourceLabel, richAnswerText, splitRichAnswer, taskParticipantDisplayName } from "@joko/contracts";
import { RichAnswer } from "./RichAnswer.js";
import { MemoryReadsFooter, useMemoryReads } from "./MemoryReadsFooter.js";
import { WorkerDispatchFooter, useWorkerDispatches } from "./WorkerDispatchFooter.js";
import { RichAnswerMedia } from "./RichAnswerMedia.js";
import { useExtensionMailLinkHandler } from "./ExtensionMailReader.js";
import { DesktopPageSearchTextAccess, PAGE_SEARCH_SCROLL_EVENT, registerDesktopPageSearchTextRow } from "./desktop-page-search.js";
import { assertBrowserActionCurrent, type BrowserActionContext, type HttpLinkOpenOptions } from "../browser-action.js";
import { copyTextOnInsecureHttp } from "../clipboard-action.js";
import { defaultRangeExtractor, elementScroll, useVirtualizer } from "@tanstack/react-virtual";
import {
  AlertCircle,
  ArrowRight,
  Box,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CircleDotDashed,
  Clipboard,
  Download,
  Ellipsis,
  FileDiff,
  FileOutput,
  FileText,
  GitFork,
  Image as ImageIcon,
  ImageOff,
  Images,
  Link2,
  ListChecks,
  MessageSquarePlus,
  Pencil,
  RotateCcw,
  RefreshCw,
  Share,
  Sparkles,
  Target,
  Terminal,
  Timer,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import ReactMarkdown from "react-markdown";
import type { Components } from "react-markdown";
import rehypeKatex from "rehype-katex";
import { GROUP_MESSAGE_REMARK_PLUGINS, TIMELINE_REMARK_PLUGINS } from "./timeline-markdown.js";
import { usePartnerConversation } from "./PartnerConversation.js";
import { DesktopMessageReadAloudAction } from "./DesktopMessageReadAloud.js";
import { partnerReplyQuoteExcerpt } from '../partner-reply-quote.js';
import { PartnerAvatar } from "./PartnerAvatar.js";
import { firstUnreadPartnerReply, formatPartnerTimeGroup, partnerTimeGroupStarts, simplifyPartnerRenderItems } from "./partner-conversation-presentation.js";
import "katex/dist/katex.min.css";
import { ArtifactDownloadButton } from "./ArtifactDownloadButton.js";
import type { OperationApi } from "../model.js";
import type { MessageKey } from "../i18n.js";
import type { ArtifactView, ComposerSelectionQuoteDraft, ErrorRecoveryActionView, ErrorView, SessionView, SubagentRunDetailView, SubagentRunView, TimelineItemView } from "../model.js";
import { sessionMessageDeepLink } from "../message-reference.js";
import { useConversationServerId } from "./ConversationLink.js";
import { parseSelectionQuoteMessage, selectionQuoteTextSourceSegments, visibleSelectionQuoteMessageText } from "../selection-quote.js";
import { executableRecoveryActions, type RecoveryActionContext } from "./coding-ui-behavior.js";
import { InlinePlanCard } from "./InlinePlanCard.js";
import { GeneratedFilesCard } from "./GeneratedFilesCard.js";
import { ExtensionBodyDisplay, ExtensionHostUiSlot, ExtensionReplyActions, ExtensionSelectionActions } from "./ExtensionHostUi.js";
import { ExtensionMessageLayout, ExtensionMessageSlot } from "./ExtensionMessageActions.js";
import { remarkExtensionMessages } from "./extension-message-document.js";
import { assistantForkBlockedMessageIds, finalAssistantMessageIds, resolveMessageDeleteTarget, resolveMessageForkTarget } from "./message-actions.js";
import { SelectionQuoteButton } from "./SelectionQuoteButton.js";
import { copyTimelineSelection } from "./timeline-selection.js";
import { SelectionQuoteChip } from "./SelectionQuoteChip.js";
import { SentPastedTextInline } from "./SentPastedTextInline.js";
import { buildSentPastedTextMessageSegments, projectSentPastedTextMessageBody } from "./sent-pasted-text.js";
import { isPersistedStopEditSource, messageDialogueRewindTarget } from "./message-rewind-behavior.js";
import { shareSelectionPinnedRenderIndexes } from "./share-selection-behavior.js";
import { ShareMessageImageEmptyError, ShareMessageImageTooLargeError, deliverShareMessageImage, shareMessageImageFilename } from "./share-message-image.js";
import { MAXIMUM_RENDERED_SHARE_MESSAGES, ShareRenderedMessageImageUnavailableError, ShareRenderedMessageNotMountedError, buildRenderedShareMessageImagePng, queryRenderedShareMessageIds } from "./share-rendered-message-image.js";
import { RENDERED_SHARE_CONTENT_PENDING_ATTRIBUTE, RENDERED_SHARE_EXCLUDE_ATTRIBUTE, RENDERED_SHARE_MESSAGE_ATTRIBUTE, RenderedShareSelectionContext, useRenderedShareSelection } from "./rendered-share-dom.js";
import { projectInlinePlanTimeline, projectPinnedPlan } from "./pinned-plan-behavior.js";
import { collectTimelineGalleryImages, moveTimelineGalleryIndex, timelineArtifactGalleryId, timelineMessageAttachmentGalleryId, type TimelineGalleryImage } from "./timeline-image-gallery.js";
import { findTimelineRenderItemIndex, insertTimelineDerivationOrigin, latestTimelineReplySpan, projectTimelineRenderItems, timelineRenderChildIndex, type TimelineRenderItem, type TimelineWorkRenderItem } from "./timeline-render-items.js";
import { TimelineViewportStore, countUnreadTimelineItems, isTimelineNearBottom, maximumTimelineSequence, repairStreamingMarkdown, resolveTimelineFollowingOnScroll, resolveTimelineReplyPin, resolveTimelineResizeScrollTop, shouldLoadEarlierTimeline, streamingMarkdownRenderValue, streamingMarkdownThrottleDelay, timelineJumpBehavior, timelineUnreadItemIds, type TimelineViewportState } from "./timeline-behavior.js";
import type { Translator } from "./types.js";
import { Button, IconButton, Modal, Pill, Spinner, Tip, TipSummary, cx, formatBytes, formatDateTime } from "./ui.js";
import { UserMessageEditBox, type ControlledUserMessageEditDraft, type UserMessageEditDraft } from "./UserMessageEditBox.js";
import { AUTOMATION_USER_MESSAGE_VISUAL_LINE_THRESHOLD, mayExceedUserMessageLineThreshold, useUserMessageAutoCollapse } from "./user-message-collapse.js";
import { MessageNavRail } from "./MessageNavRail.js";
import { PrevMessageJumpChip } from "./PrevMessageJumpChip.js";
import { MessageUsageMeta } from "./MessageUsageMeta.js";
import { PartnerLearningFooter } from "./PartnerLearningFooter.js";
import { PartnerPrivateSentCard } from "./PartnerPrivateSentCard.js";
import { SubagentInlineCard } from "./SubagentInlineCard.js";
import {
  PartnerDelegationInlineCard,
  type PartnerDelegationCardActions
} from "./PartnerDelegationInlineCard.js";
import { readPartnerDelegationCardData } from "./partner-delegation-card-data.js";
import { deriveMessageNavEntries } from "./message-nav-rail.js";
import { usePreviousUserMessageJump } from "./use-prev-message-jump.js";
import { consumeMessageNavBackfillRound, resetMessageNavBackfillBudget, scheduleMessageNavBackfill, shouldBackfillMessageNav, type MessageNavBackfillBudget } from "./message-nav-backfill.js";
import { TimelineCopyAsImageBlock } from "./TimelineCopyAsImageBlock.js";
import { timelineMathToLatex, timelineTableToTsv } from "./timeline-image-export.js";
import { TimelineCodeBlock } from "./TimelineCodeBlock.js";
import { TimelineMermaidBlock } from "./TimelineMermaidBlock.js";
import { TimelineTextAttachmentLightbox } from "./TimelineTextAttachmentLightbox.js";
import { timelineArtifactSupportsTextPreview } from "./timeline-text-attachment.js";
import { TimelineArtifactMedia, timelineArtifactMediaKind } from "./TimelineArtifactMedia.js";
import { TimelineArtifactModel, timelineArtifactModelKind } from "./TimelineArtifactModel.js";
import { NativeArtifactFileActionsMenu, NativeFileActionsContext } from "./NativeFileCopyMenu.js";
import { useTimelineArtifactUrlCache } from "./timeline-artifact-url-cache.js";
import { McpAppCard } from "./McpAppCard.js";
import { ExtensionCard } from "./ExtensionCard.js";
import { AudioArtworkContext } from "./AudioArtwork.js";
import { timelineErrorCopy } from "../timeline-error-copy.js";
import { GAMEPAD_SCROLL_EVENT } from "../gamepad-client.js";
import { useAppInputTimelineOwner } from "../app-input-owners.js";
import {
  TIMELINE_HISTORY_NAVIGATION_KEYS,
  TIMELINE_TOUCH_UP_INTENT_THRESHOLD_PX,
  hasNestedTimelineScrollerThatCanMoveDown,
  hasNestedTimelineScrollerThatCanMoveUp,
  isEditableTimelineKeyboardTarget,
  isTimelineVerticalScrollbarPress,
  shouldRepinTimelineOnDownIntent,
  shouldRepinTimelineOnWheel,
  shouldUnpinTimelineOnScrollbarDrag,
  shouldUnpinTimelineOnUpIntent,
  shouldUnpinTimelineOnWheel
} from "./timeline-follow-intent.js";
import { ToolPayloadLightbox, ToolPayloadOpenButton } from "./ToolPayloadLightbox.js";
import { parseToolFileChangeSet, type ToolFileChangeView } from "@joko/contracts";
import { describeToolPresentation, type ToolPresentationAction } from "@joko/contracts";
import { WorkspaceImageLightbox } from "./WorkspaceImageLightbox.js";
import type { ToolPayloadSection } from "@joko/contracts";
import { SentMessageReferenceChips, SentMessageReferenceText, TimelineLinkSourceContext, TimelineMarkdownImage, TimelineMarkdownLink, type TimelineReferenceActions, type TimelineWorkspaceAsset, type TimelineWorkspaceDirectoryDownload } from "./TimelineReferenceContent.js";
import type { WorkspacePathStyle } from "./workspace-tree-state.js";
import { validSentInputMentionRanges } from "./timeline-references.js";
import { normalizeTimelineMathDelimiters } from "./timeline-markdown-math.js";
import { TimelineMarkdownDocument } from "./TimelineMarkdownDocument.js";
import { taskMarkdownUrl } from "./TaskSettingsLink.js";
import { stripObjectiveVerdict } from "../objective-verdict.js";
import { TimelineFadeElement } from "./TimelineFadeElement.js";
import { PersonalDevelopmentReport } from "./PersonalDevelopmentReport.js";
import {
  commitTimelineWordFadeCandidate,
  createTimelineWordFadeCandidate,
  markTimelineWordFadeSettled,
  rehypeTimelineStreamFade,
  releaseTimelineWordFadeState,
  timelineStreamFadeActive,
  timelineWordFadeState
} from "./timeline-stream-fade.js";
import "./Timeline.stream-fade.css";

const timelineViewports = new TimelineViewportStore();
const workGroupExpansion = new Map<string, boolean>();
const TimelineSearchOnly = createContext(false);
const MEASURED_TIMELINE_ROW = "[data-timeline-item-id]:not([data-timeline-search-only])";
const WORK_GROUP_ANCHOR_MS = 300;
const TIMELINE_FORWARD_SCROLL_KEYS: ReadonlySet<string> = new Set(["ArrowDown", "PageDown", "End", " "]);
const TIMELINE_REHYPE_PLUGINS: NonNullable<ComponentProps<typeof ReactMarkdown>["rehypePlugins"]> = [
  [rehypeKatex, { strict: "ignore", errorColor: "inherit" }]
];

interface TimelineImageGalleryContextValue {
  readonly open: (imageId: string, trigger: HTMLElement) => void;
}

const TimelineImageGalleryContext = createContext<TimelineImageGalleryContextValue | undefined>(undefined);

interface TimelineSubagentContextValue {
  readonly runs: ReadonlyMap<string, SubagentRunView>;
  readonly details: ReadonlyMap<string, SubagentRunDetailView>;
  readonly onOpen?: (runId: string) => void;
  readonly onStop?: (runId: string) => Promise<void>;
}

const TimelineSubagentContext = createContext<TimelineSubagentContextValue>({ runs: new Map(), details: new Map() });

const TimelinePartnerDelegationContext = createContext<PartnerDelegationCardActions>({});

interface TimelinePersonalizationContextValue {
  readonly onSendRichAnswer?: (text: string, receiptKey: string) => Promise<boolean>;
  readonly resolveTaskSender?: (sessionId: string) => (() => void) | undefined;
  readonly onSendPartnerStarter?: (text: string, eventId: string) => Promise<boolean>;
  readonly ownerKey: string;
  readonly answerStateOwnerKey?: string;
  readonly locale?: string;
  readonly streamFadeEnabled: boolean;
  readonly composerSendShortcut?: import("../local-state.js").ComposerSendShortcutPreference;
  readonly reducedMotion: boolean;
  readonly sessionId: string;
  readonly scheduleProfile?: { readonly profileId: string; readonly serverId: string };
  readonly messageById?: (id: string) => TimelineItemView | undefined;
  readonly workspaceId?: string;
  readonly workspacePathStyle?: WorkspacePathStyle;
  readonly onReadArtifact?: OperationApi["readSessionArtifact"];
  readonly readRuntimeHandoff?: (eventId: string, signal: AbortSignal) => Promise<RuntimeHandoffInspection | undefined>;
  readonly onOpenHttpLink?: (url: string, options?: HttpLinkOpenOptions) => void | Promise<void>;
  readonly onOpenWorkspaceHtml?: (path: string, options?: HttpLinkOpenOptions) => void | Promise<void>;
  readonly onDownloadWorkspaceDirectory?: TimelineWorkspaceDirectoryDownload;
  readonly onLoadWorkspaceAsset?: (path: string) => Promise<TimelineWorkspaceAsset>;
  readonly onWorkspaceImageToComposer?: import("../file-attachment-insertion.js").ImageToChat;
}

const TimelinePersonalizationContext = createContext<TimelinePersonalizationContextValue>({
  ownerKey: "",
  streamFadeEnabled: true,
  reducedMotion: false,
  sessionId: ""
});

export interface InlinePlanVisibility {
  readonly key: string;
  readonly visible: boolean;
}

export interface TimelineShareSelection {
  readonly selectedIds: ReadonlySet<string>;
}

interface TimelineReadingAnchor {
  readonly itemId: string;
  readonly offset: number;
}

interface TimelineAnchorRestore extends TimelineReadingAnchor {
  readonly earlierPage?: { readonly firstItemId: string; loadingObserved: boolean; merged: boolean };
  readonly historyOwnerKey?: string;
}

interface TimelineHistoryDeletion {
  readonly previousHistoryOwnerKey: string;
  readonly deletedEventIds: readonly string[];
  readonly readNeighbor: (itemId: string, eventId: string, adopt: () => boolean) => Promise<void>;
}

interface TimelineWorkGroupAnchor {
  readonly header: HTMLButtonElement;
  readonly viewport: HTMLDivElement;
  readonly offset: number;
  readonly expiresAt: number;
  readonly tail: TimelineItemView | undefined;
}

export interface TimelineMessageEdit {
  readonly messageId?: string;
  readonly stopRunning: boolean;
  readonly blockedReason?: string;
  readonly begin: (item: TimelineItemView) => boolean;
  readonly submit: (item: TimelineItemView, text: string) => Promise<void>;
}

interface TimelineMessageEditDraft {
  readonly owner: string;
  readonly token: symbol;
  readonly messageId: string;
  readonly sourceEventId: string;
  readonly stoppedSource?: TimelineItemView;
  readonly draft: UserMessageEditDraft;
}

export function Timeline({ workerDispatch, onOpenDispatchedWorker, memoryApi, readRuntimeHandoff, ownerKey, viewportOwnerKey, answerStateOwnerKey, onSendRichAnswer, onSendPartnerStarter, resolveTaskSender, sessionId, scheduleProfile, sessionName, workspaceId, workspacePathStyle, onReadArtifact, items, sessionActive, derivationOrigin, sessionCreatedAt, onOpenDerivationOrigin, messageNavRailEnabled, streamFadeEnabled, composerSendShortcut = "enter", onOpenHttpLink, onOpenWorkspaceHtml, onDownloadWorkspaceDirectory, onLoadWorkspaceAsset, onWorkspaceImageToComposer, subagentRuns, subagentRunDetails, onOpenSubagent, onStopSubagent, onGetPartnerDelegation, onCancelPartnerDelegation, onOpenPartnerSession, hasEarlier, unloadedGapBefore, historyLoading, historyError, historyOwnerKey, historyDeletion, onLoadEarlier, followLatestSignal = 0, focusRequest, bottomInset = 0, retryRunId, locale, t, onRetry, onRecovery, recoveryContext, onArtifactUrl, onArtifactUrlRelease, onArtifactDownload, onWorkspaceRewind, onOpenGeneratedFile, onOpenTurnReview, onReobserveReview, onAddMessageToComposer, onAddSelectionToComposer, onAskSideChat, onForkMessage, canForkMessage, forkingMessageId, shareSelection, onStartShareSelection, onToggleShareMessage, messageEdit, onPreviewMessageRewind, canPreviewMessageRewind, rewindToStartSupported, onDeleteMessage, messageDeleteBlockedReason, messageActionResetSignal, onInlinePlanVisibilityChange, onRootChange }: {
  readonly onSendRichAnswer?: (text: string, receiptKey: string) => Promise<boolean>;
  readonly resolveTaskSender?: (sessionId: string) => (() => void) | undefined;
  readonly onSendPartnerStarter?: (text: string, eventId: string) => Promise<boolean>;
  readonly ownerKey: string;
  readonly viewportOwnerKey: string;
  readonly memoryApi?: () => import("@joko/contracts").SavedMemoryApi;
  readonly readRuntimeHandoff?: TimelinePersonalizationContextValue["readRuntimeHandoff"];
  readonly workerDispatch?: import("@joko/contracts").WorkerDispatchApi;
  readonly onOpenDispatchedWorker?: (sessionId: string) => void;
  readonly answerStateOwnerKey?: string;
  readonly sessionId: string;
  readonly scheduleProfile?: { readonly profileId: string; readonly serverId: string };
  readonly sessionName: string;
  readonly workspaceId?: string;
  readonly workspacePathStyle?: WorkspacePathStyle;
  readonly onReadArtifact?: OperationApi["readSessionArtifact"];
  readonly items: readonly TimelineItemView[];
  readonly sessionActive: boolean;
  readonly derivationOrigin?: NonNullable<SessionView["derivationOrigin"]>;
  readonly sessionCreatedAt?: number;
  readonly onOpenDerivationOrigin?: () => void;
  readonly messageNavRailEnabled: boolean;
  readonly streamFadeEnabled: boolean;
  readonly composerSendShortcut?: import("../local-state.js").ComposerSendShortcutPreference;
  readonly onOpenHttpLink?: (url: string, options?: HttpLinkOpenOptions) => void | Promise<void>;
  readonly onOpenWorkspaceHtml?: (path: string, options?: HttpLinkOpenOptions) => void | Promise<void>;
  readonly onDownloadWorkspaceDirectory?: TimelineWorkspaceDirectoryDownload;
  readonly onLoadWorkspaceAsset?: (path: string) => Promise<TimelineWorkspaceAsset>;
  readonly onWorkspaceImageToComposer?: import("../file-attachment-insertion.js").ImageToChat;
  readonly subagentRuns?: ReadonlyMap<string, SubagentRunView>;
  readonly subagentRunDetails?: ReadonlyMap<string, SubagentRunDetailView>;
  readonly onOpenSubagent?: (runId: string) => void;
  readonly onStopSubagent?: (runId: string) => Promise<void>;
  readonly onGetPartnerDelegation?: OperationApi["getPartnerDelegation"];
  readonly onCancelPartnerDelegation?: OperationApi["cancelPartnerDelegation"];
  readonly onOpenPartnerSession?: (sessionId: string) => void;
  readonly hasEarlier: boolean;
  readonly historyLoading: boolean;
  readonly unloadedGapBefore?: string;
  readonly historyError?: string;
  readonly historyOwnerKey?: string;
  readonly historyDeletion?: TimelineHistoryDeletion;
  readonly onLoadEarlier: () => Promise<void>;
  readonly followLatestSignal?: number;
  readonly focusRequest?: { readonly itemId: string; readonly requestId: number };
  readonly bottomInset?: number;
  readonly retryRunId?: string;
  readonly locale: string;
  readonly t: Translator;
  readonly onRetry?: (error: ErrorView) => void;
  readonly onRecovery?: (error: ErrorView, action: ErrorRecoveryActionView) => void;
  readonly recoveryContext?: RecoveryActionContext;
  readonly onArtifactUrl: (blobId: string) => Promise<string>;
  readonly onArtifactUrlRelease: (blobId: string) => void;
  readonly onArtifactDownload: OperationApi["downloadArtifact"];
  readonly onWorkspaceRewind?: (workspaceId: string, changeSetId: string) => void;
  readonly onOpenGeneratedFile?: (workspaceId: string, relativePath: string) => void;
  readonly onOpenTurnReview?: (changeSetId: string, relativePath?: string) => void;
  readonly onReobserveReview?: (reviewRunId: string) => Promise<void>;
  readonly onAddMessageToComposer?: (item: TimelineItemView) => void;
  readonly onAddSelectionToComposer?: (quotes: readonly ComposerSelectionQuoteDraft[]) => void;
  readonly onAskSideChat?: (quote: ComposerSelectionQuoteDraft) => void;
  readonly onForkMessage?: (item: TimelineItemView) => void;
  readonly canForkMessage?: (item: TimelineItemView) => boolean;
  readonly forkingMessageId?: string;
  readonly shareSelection?: TimelineShareSelection;
  readonly onStartShareSelection?: (item: TimelineItemView) => void;
  readonly onToggleShareMessage?: (itemId: string, extendRange: boolean) => void;
  readonly messageEdit?: TimelineMessageEdit;
  readonly onPreviewMessageRewind?: (item: TimelineItemView) => void; readonly canPreviewMessageRewind?: (item: TimelineItemView) => boolean; readonly rewindToStartSupported?: boolean;
  readonly onDeleteMessage?: (item: TimelineItemView) => void;
  readonly messageDeleteBlockedReason?: string;
  readonly messageActionResetSignal?: number;
  readonly onInlinePlanVisibilityChange?: (visibility: InlinePlanVisibility | null) => void;
  readonly onRootChange?: (root: HTMLDivElement | null) => void;
}): JSX.Element {
  const mailLinkContext = useExtensionMailLinkHandler(onOpenHttpLink);
  const planTimelineItems = useMemo(() => projectInlinePlanTimeline(items), [items]);
  const partnerConversation = usePartnerConversation();
  const partnerPresentation = partnerConversation?.kind === "partner";
  const showPrivateSent = partnerPresentation && partnerConversation.partner?.canonicalSessionId === sessionId;
  const currentPlan = useMemo(() => projectPinnedPlan(items), [items]);
  const renderItems = useMemo(
    () => insertTimelineDerivationOrigin(
      partnerPresentation ? simplifyPartnerRenderItems(projectTimelineRenderItems(items, { sessionActive, unloadedGapBefore }), sessionActive, showPrivateSent)
        : projectTimelineRenderItems(planTimelineItems, { sessionActive, unloadedGapBefore }),
      derivationOrigin,
      sessionCreatedAt
    ),
    [derivationOrigin, items, partnerPresentation, planTimelineItems, sessionActive, sessionCreatedAt, showPrivateSent, unloadedGapBefore]
  );
  const partnerTimeGroups = useMemo(() => partnerPresentation ? partnerTimeGroupStarts(renderItems) : new Map<string, number>(), [partnerPresentation, renderItems]);
  const firstPartnerUnread = partnerPresentation ? firstUnreadPartnerReply(renderItems, partnerConversation.entryReadCursor) : undefined;
  const renderIndexByChildId = useMemo(() => timelineRenderChildIndex(renderItems), [renderItems]);
  const assistantMessageActions = useMemo(() => finalAssistantMessageIds(items), [items]);
  const readTurns = useMemo(() => items.flatMap(item => item.kind === "assistant" && item.runId && assistantMessageActions.has(item.id)
    ? [item.runId] : []), [items, assistantMessageActions]);
  const memoryReads = useMemoryReads(partnerPresentation ? undefined : memoryApi, ownerKey, sessionId, readTurns, sessionActive);
  const dispatches = useWorkerDispatches(shareSelection || partnerPresentation ? undefined : workerDispatch, items, assistantMessageActions, sessionActive);
  const blockedAssistantForks = useMemo(() => assistantForkBlockedMessageIds(items, sessionActive), [items, sessionActive]);
  const galleryImages = useMemo(() => collectTimelineGalleryImages(items), [items]);
  const messageNavEntries = useMemo(() => deriveMessageNavEntries(items, t), [items, t]);
  const userMessageIds = useMemo(() => messageNavEntries.map((entry) => entry.id), [messageNavEntries]);
  const messageNavBackfillBudgetRef = useRef<MessageNavBackfillBudget>({ sessionId, rounds: 0 });
  messageNavBackfillBudgetRef.current = resetMessageNavBackfillBudget(messageNavBackfillBudgetRef.current, sessionId);
  const [openGallery, setOpenGallery] = useState<{ readonly imageId: string; readonly trigger: HTMLElement }>();
  const editOwner = JSON.stringify([ownerKey, sessionId, messageActionResetSignal]);
  const [editingRow, setEditingRow] = useState<TimelineMessageEditDraft>();
  const currentEdit = editingRow?.owner === editOwner && shareSelection === undefined
    && !historyDeletion?.deletedEventIds.includes(editingRow.sourceEventId) ? editingRow : undefined;
  const [messageNavRailCoversNavigation, setMessageNavRailCoversNavigation] = useState(false);
  useEffect(() => {
    setEditingRow(previous => previous?.owner === editOwner && shareSelection === undefined
      && !historyDeletion?.deletedEventIds.includes(previous.sourceEventId) ? previous : undefined);
  }, [editOwner, shareSelection, historyDeletion]);
  const beginInlineEdit = (item: TimelineItemView): void => {
    if (item.sourceEventId === undefined || !messageEdit?.begin(item)) return;
    setEditingRow({ owner: editOwner, token: Symbol(), messageId: item.id, sourceEventId: item.sourceEventId,
      ...(messageEdit.stopRunning ? { stoppedSource: item } : {}),
      draft: { text: parseSelectionQuoteMessage(item.text ?? "", item.quotesEncoded === true).body, submitting: false } });
  };
  useEffect(() => { if (!messageNavRailEnabled) setMessageNavRailCoversNavigation(false); }, [messageNavRailEnabled]);
  const loadArtifactUrl = useTimelineArtifactUrlCache(ownerKey, onArtifactUrl, onArtifactUrlRelease);
  const artworkGateway = useMemo(() => ({ acquire: onArtifactUrl, release: onArtifactUrlRelease }), [ownerKey, onArtifactUrl, onArtifactUrlRelease]);
  const openGalleryImage = useCallback((imageId: string, trigger: HTMLElement): void => {
    // Modal and lightbox surfaces are mutually exclusive. The lightbox owns the
    // same shortcut/scroll lock while open, so a hidden dialog cannot stack.
    if (document.body.classList.contains("modal-open")) return;
    setOpenGallery({ imageId, trigger });
  }, []);
  const galleryContext = useMemo<TimelineImageGalleryContextValue>(() => ({ open: openGalleryImage }), [openGalleryImage]);
  const loadingHistoryOwnerKey = historyLoading ? historyOwnerKey : undefined;
  const restoredViewportRef = useRef<{ readonly ownerKey: string; readonly viewport: TimelineViewportState } | undefined>(undefined);
  if (restoredViewportRef.current?.ownerKey !== viewportOwnerKey) {
    restoredViewportRef.current = { ownerKey: viewportOwnerKey, viewport: timelineViewports.restore(viewportOwnerKey, items, loadingHistoryOwnerKey) };
  }
  const restoredViewport = restoredViewportRef.current.viewport;
  const restoredAnchor = restoredViewport.anchorItemId === undefined ? undefined
    : { itemId: restoredViewport.anchorItemId, offset: restoredViewport.anchorOffset };
  const initialRestoreAnchor = restoredViewport.following || restoredAnchor === undefined ? undefined : {
    ...restoredAnchor,
    historyOwnerKey: restoredViewport.historyOwnerKey === loadingHistoryOwnerKey ? loadingHistoryOwnerKey : undefined
  };
  const viewportOwnerRef = useRef(viewportOwnerKey);
  const scrollRef = useRef<HTMLDivElement>(null);
  const bindScrollRoot = useCallback((root: HTMLDivElement | null): void => {
    scrollRef.current = root;
    onRootChange?.(root);
  }, [onRootChange]);
  const contentRef = useRef<HTMLDivElement>(null);
  const previousMessageJump = usePreviousUserMessageJump({ scrollRef, userMessageIds, resetKey: viewportOwnerKey });
  const [followingState, setFollowingState] = useState({ ownerKey: viewportOwnerKey, value: restoredViewport.following });
  const [unreadState, setUnreadState] = useState({ ownerKey: viewportOwnerKey, value: restoredViewport.unreadCount });
  const following = followingState.ownerKey === viewportOwnerKey ? followingState.value : restoredViewport.following;
  const unreadCount = unreadState.ownerKey === viewportOwnerKey ? unreadState.value : restoredViewport.unreadCount;
  const setFollowing = useCallback((value: boolean): void => {
    if (viewportOwnerRef.current === viewportOwnerKey) setFollowingState({ ownerKey: viewportOwnerKey, value });
  }, [viewportOwnerKey]);
  const setUnreadCount = useCallback((value: number): void => {
    if (viewportOwnerRef.current === viewportOwnerKey) setUnreadState({ ownerKey: viewportOwnerKey, value });
  }, [viewportOwnerKey]);
  const [focusedItemId, setFocusedItemId] = useState<string>();
  const [nearHistoryStart, setNearHistoryStart] = useState(true);
  const followingRef = useRef(restoredViewport.following);
  const latestReply = useMemo(() => partnerPresentation ? undefined : latestTimelineReplySpan(renderItems), [partnerPresentation, renderItems]);
  const replyStart = latestReply === undefined ? undefined : renderItems[latestReply.start];
  const replyKey = replyStart?.type === "item" ? JSON.stringify([viewportOwnerKey, replyStart.item.runId ?? replyStart.item.messageId ?? replyStart.key]) : undefined;
  const currentReplyRef = useRef<{ key: string; first: string; last: string; question?: string; bottomInset: number } | undefined>(undefined);
  currentReplyRef.current = latestReply && replyKey ? { key: replyKey, first: renderItems[latestReply.start]!.key, last: renderItems[latestReply.end]!.key,
    question: latestReply.question === undefined ? undefined : renderItems[latestReply.question]?.key, bottomInset } : undefined;
  const explicitBottomRef = useRef<string | undefined>(undefined);
  const topPinnedRef = useRef<string | undefined>(undefined);
  const [topPinned, setTopPinned] = useState<string>();
  if (explicitBottomRef.current !== replyKey) explicitBottomRef.current = undefined;
  if (topPinnedRef.current !== replyKey) topPinnedRef.current = undefined;
  const nearBottomRef = useRef(restoredViewport.following || restoredViewport.nearBottom === true);
  const unreadCountRef = useRef(restoredViewport.unreadCount);
  const knownUnreadItemIdsRef = useRef<ReadonlySet<string>>(restoredViewport.knownUnreadItemIds);
  const maximumSequenceRef = useRef<bigint | undefined>(restoredViewport.maximumSequence);
  const viewportAnchorRef = useRef<TimelineReadingAnchor | undefined>(restoredAnchor);
  const restoreAnchorRef = useRef<TimelineAnchorRestore | undefined>(initialRestoreAnchor);
  const previousHistoryRef = useRef<{ readonly owner?: string; readonly items: readonly TimelineItemView[] } | undefined>(undefined);
  const deletionReadingRequestRef = useRef<object | undefined>(undefined);
  const workGroupAnchorRef = useRef<TimelineWorkGroupAnchor | undefined>(undefined);
  const historyOwnerKeyRef = useRef(historyOwnerKey);
  historyOwnerKeyRef.current = historyOwnerKey;
  const itemsRef = useRef(items);
  itemsRef.current = items;
  if (viewportOwnerRef.current !== viewportOwnerKey) {
    viewportOwnerRef.current = viewportOwnerKey;
    followingRef.current = restoredViewport.following;
    nearBottomRef.current = restoredViewport.following || restoredViewport.nearBottom === true;
    unreadCountRef.current = restoredViewport.unreadCount;
    knownUnreadItemIdsRef.current = restoredViewport.knownUnreadItemIds;
    maximumSequenceRef.current = restoredViewport.maximumSequence;
    viewportAnchorRef.current = restoredAnchor;
    restoreAnchorRef.current = initialRestoreAnchor;
    workGroupAnchorRef.current = undefined;
  }
  const followLatestSignalRef = useRef(followLatestSignal);
  const previousScrollTopRef = useRef(0);
  const programmaticScrollUntilRef = useRef(0);
  const touchYRef = useRef<number | undefined>(undefined);
  const handledFocusRequestRef = useRef<number | undefined>(undefined);
  const focusTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const activeFocusRequestRef = useRef<typeof focusRequest>(undefined);
  const pendingSearchFocusRef = useRef<string | undefined>(undefined);
  const navigationGenerationRef = useRef(0);
  const navigationFrameRef = useRef<number | undefined>(undefined);
  const viewportFrameRef = useRef<number | undefined>(undefined);
  const scrollbarDragRef = useRef<{
    readonly owner: { readonly ownerKey: string; readonly sessionId: string };
    readonly node: HTMLDivElement;
    readonly startScrollTop: number;
    previousScrollTop: number;
  } | undefined>(undefined);
  const navigationOwnerRef = useRef({ ownerKey, sessionId });
  if (navigationOwnerRef.current.ownerKey !== ownerKey || navigationOwnerRef.current.sessionId !== sessionId) {
    navigationOwnerRef.current = { ownerKey, sessionId };
    touchYRef.current = undefined;
    scrollbarDragRef.current = undefined;
    workGroupAnchorRef.current = undefined;
  }
  const focusRequestRef = useRef(focusRequest);
  focusRequestRef.current = focusRequest;
  const navigationDocumentActiveRef = useRef(true);
  const loadEarlierInFlightRef = useRef(false);
  const reducedMotion = usePrefersReducedMotion();
  const personalizationContext = useMemo<TimelinePersonalizationContextValue>(() => ({
    ownerKey,
    answerStateOwnerKey,
    onSendRichAnswer,
    resolveTaskSender,
    onSendPartnerStarter: items.some(item => item.kind === "user") ? undefined : onSendPartnerStarter,
    locale,
    streamFadeEnabled,
    composerSendShortcut,
    reducedMotion,
    sessionId,
    ...(scheduleProfile === undefined ? {} : { scheduleProfile }),
    messageById: id => items.find(item => (item.messageId ?? item.id) === id && ['user', 'assistant'].includes(item.kind)),
    workspaceId,
    ...(workspacePathStyle === undefined ? {} : { workspacePathStyle }),
    onReadArtifact,
    readRuntimeHandoff,
    ...(mailLinkContext === undefined ? {} : { onOpenHttpLink: mailLinkContext }),
    ...(onOpenWorkspaceHtml === undefined ? {} : { onOpenWorkspaceHtml }),
    onDownloadWorkspaceDirectory,
    ...(onLoadWorkspaceAsset === undefined ? {} : { onLoadWorkspaceAsset }),
    ...(onWorkspaceImageToComposer === undefined ? {} : { onWorkspaceImageToComposer })
  }), [items, onLoadWorkspaceAsset, mailLinkContext, onOpenWorkspaceHtml, onDownloadWorkspaceDirectory, onWorkspaceImageToComposer, onReadArtifact, readRuntimeHandoff, workspaceId, workspacePathStyle, ownerKey, answerStateOwnerKey, onSendRichAnswer, onSendPartnerStarter, resolveTaskSender, locale, reducedMotion, sessionId, streamFadeEnabled, composerSendShortcut]);
  const subagentContext = useMemo<TimelineSubagentContextValue>(() => ({
    runs: subagentRuns ?? new Map(),
    details: subagentRunDetails ?? new Map(),
    ...(onOpenSubagent === undefined ? {} : { onOpen: onOpenSubagent }),
    ...(onStopSubagent === undefined ? {} : { onStop: onStopSubagent })
  }), [onOpenSubagent, onStopSubagent, subagentRunDetails, subagentRuns]);
  const partnerDelegationContext = useMemo<PartnerDelegationCardActions>(() => ({
    ...(onGetPartnerDelegation === undefined ? {} : { get: onGetPartnerDelegation }),
    ...(onCancelPartnerDelegation === undefined ? {} : { cancel: onCancelPartnerDelegation }),
    ...(onOpenPartnerSession === undefined ? {} : { openSession: onOpenPartnerSession })
  }), [onCancelPartnerDelegation, onGetPartnerDelegation, onOpenPartnerSession]);
  const pinnedShareRows = useMemo(() => {
    if (shareSelection === undefined) return [];
    return shareSelectionPinnedRenderIndexes(shareSelection.selectedIds, renderIndexByChildId, MAXIMUM_RENDERED_SHARE_MESSAGES);
  }, [renderIndexByChildId, shareSelection]);
  const pageSearchOpen = useContext(DesktopPageSearchTextAccess);
  const timelineEmpty = items.length === 0;
  const pinnedEditRow = currentEdit === undefined ? undefined : renderIndexByChildId.get(currentEdit.messageId);
  const pageSearchRows = useMemo(() => {
    const indexes = new Set<number>();
    if (!pageSearchOpen || partnerPresentation) return indexes;
    renderItems.forEach((row, index) => {
      if (row.type === "item" && (row.item.kind === "user" || row.item.kind === "assistant")
        && row.item.streaming !== true && row.item.partnerPrivateOrigin === undefined && row.item.partnerPrivateSent === undefined) {
        indexes.add(index);
      }
    });
    return indexes;
  }, [pageSearchOpen, partnerPresentation, renderItems]);
  const ordinaryWindowRowsRef = useRef<ReadonlySet<number>>(new Set());
  const extractTimelineRange = useCallback((range: Parameters<typeof defaultRangeExtractor>[0]): number[] => {
    const visible = defaultRangeExtractor(range);
    const pinnedReply = following ? latestReply : undefined;
    if (!pinnedReply && pinnedEditRow === undefined && pinnedShareRows.length === 0 && pageSearchRows.size === 0) return visible;
    const ordinaryWindowRows = new Set([...visible, ...pinnedShareRows]);
    if (pinnedReply) {
      ordinaryWindowRows.add(pinnedReply.start);
      ordinaryWindowRows.add(pinnedReply.end);
      if (pinnedReply.question !== undefined) ordinaryWindowRows.add(pinnedReply.question);
    }
    if (pinnedEditRow !== undefined) ordinaryWindowRows.add(pinnedEditRow);
    ordinaryWindowRowsRef.current = ordinaryWindowRows;
    return [...new Set([...ordinaryWindowRows, ...pageSearchRows])].sort((left, right) => left - right);
  }, [following, latestReply?.start, latestReply?.end, latestReply?.question, pageSearchRows, pinnedEditRow, pinnedShareRows]);
  const virtualizer = useVirtualizer({
    count: renderItems.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => estimateRenderHeight(renderItems[index]),
    scrollToFn: (offset, options, instance) => {
      const earlier = restoreAnchorRef.current?.earlierPage;
      if (options.adjustments !== undefined && earlier !== undefined
        && (earlier.merged || !historyLoading && historyError === undefined && items[0]?.id !== earlier.firstItemId)) {
        // Timeline aligns a measured row from its live viewport. The virtualizer
        // may still have the scroll offset from before that alignment.
        return;
      }
      elementScroll(offset, options, instance);
      // Measurement corrections are our own movement, including when their
      // native scroll notification arrives after the programmatic window.
      if (instance.scrollElement !== null) previousScrollTopRef.current = instance.scrollElement.scrollTop;
    },
    overscan: 8,
    getItemKey: (index) => renderItems[index]?.key ?? index,
    rangeExtractor: extractTimelineRange
  });
  const measureTimelineRow = useCallback((node: HTMLDivElement | null): void => {
    if (node !== null) registerDesktopPageSearchTextRow(node, false);
    virtualizer.measureElement(node);
  }, [virtualizer]);
  const bindPageSearchTextRow = useCallback((node: HTMLDivElement | null): void => {
    if (node !== null) registerDesktopPageSearchTextRow(node, true);
  }, []);
  const positionVirtualRow = useCallback((index: number, align: "start" | "center"): void => {
    if (!navigationDocumentActiveRef.current) return;
    const offset = virtualizer.getOffsetForIndex(index, align)?.[0];
    // Timeline owns subsequent alignment and cancellation; the virtualizer's
    // scrollToIndex retries can otherwise outlive the original navigation.
    if (offset !== undefined) virtualizer.scrollToOffset(offset, { behavior: "auto" });
  }, [virtualizer]);
  const lastItem = items.at(-1);
  const virtualRows = virtualizer.getVirtualItems();
  const renderedRowsKey = virtualRows.map((row) => row.key).join("\u0000");
  const isSearchOnlyRow = (index: number): boolean => pageSearchRows.has(index) && !ordinaryWindowRowsRef.current.has(index);
  const measuredRowsKey = pageSearchRows.size === 0 ? renderedRowsKey
    : virtualRows.filter((row) => !isSearchOnlyRow(row.index)).map((row) => row.key).join("\u0000");
  const estimateMessageNavEntryTop = useCallback((itemId: string, contentTop: number): number | null => {
    const renderIndex = renderIndexByChildId.get(itemId);
    if (renderIndex === undefined) return null;
    const measurement = virtualizer.measurementsCache[renderIndex];
    return measurement === undefined ? null : contentTop + measurement.start;
  }, [renderIndexByChildId, virtualizer]);

  useEffect(() => {
    const root = scrollRef.current;
    const ownerDocument = root?.ownerDocument;
    const ownerWindow = ownerDocument?.defaultView;
    if (!partnerPresentation || partnerConversation?.confirmed !== true || root === null || ownerWindow == null
      || historyLoading || historyError !== undefined || sessionActive) return;
    let frame: number | undefined;
    const acknowledgeVisibleTail = (): void => {
      frame = undefined;
      if (!navigationDocumentActiveRef.current || !followingRef.current || restoreAnchorRef.current !== undefined
        || ownerDocument?.visibilityState !== "visible" || !ownerDocument.hasFocus() || !root.isConnected || root.clientHeight <= 0
        || !shouldRepinTimelineOnDownIntent({ distanceFromEnd: root.scrollHeight - root.scrollTop - root.clientHeight })) return;
      const bounds = root.getBoundingClientRect();
      const visibleKeys = new Set([...root.querySelectorAll<HTMLElement>("[data-timeline-item-id]")].filter((node) => {
        const rect = node.getBoundingClientRect();
        return rect.bottom > bounds.top && rect.top < bounds.bottom && rect.height > 0;
      }).map((node) => node.dataset.timelineItemId));
      let cursor = 0n;
      for (const row of renderItems) if (visibleKeys.has(row.key) && row.type === "item" && row.item.kind === "assistant"
        && row.item.streaming !== true && row.item.partnerPrivateOrigin === undefined && (row.item.completionCursor ?? 0n) > cursor) cursor = row.item.completionCursor!;
      if (cursor > 0n) partnerConversation.acknowledge(cursor);
    };
    const schedule = (): void => {
      if (frame !== undefined) ownerWindow.cancelAnimationFrame(frame);
      frame = ownerWindow.requestAnimationFrame(acknowledgeVisibleTail);
    };
    schedule();
    root.addEventListener("scroll", schedule, { passive: true });
    ownerWindow.addEventListener("focus", schedule);
    ownerDocument?.addEventListener("visibilitychange", schedule);
    return () => {
      if (frame !== undefined) ownerWindow.cancelAnimationFrame(frame);
      root.removeEventListener("scroll", schedule);
      ownerWindow.removeEventListener("focus", schedule);
      ownerDocument?.removeEventListener("visibilitychange", schedule);
    };
  }, [following, historyError, historyLoading, partnerPresentation, partnerConversation?.acknowledge, partnerConversation?.confirmed, partnerConversation?.readRetry, renderItems, renderedRowsKey, sessionActive]);

  useLayoutEffect(() => {
    if (onInlinePlanVisibilityChange === undefined) return;
    if (currentPlan === undefined) {
      onInlinePlanVisibilityChange(null);
      return;
    }
    const inline = planTimelineItems.find((item) => item.inlinePlan?.sourceItemIds.includes(currentPlan.sourceItemId) === true)?.inlinePlan;
    const root = scrollRef.current;
    const card = root === null || inline === undefined
      ? undefined
      : [...root.querySelectorAll<HTMLElement>("[data-inline-plan-key]")]
        .find((candidate) => candidate.dataset.inlinePlanKey === inline.identity);
    if (root === null || card === undefined) {
      onInlinePlanVisibilityChange({ key: currentPlan.identity, visible: false });
      return;
    }

    const reportVisibility = (): void => {
      const cardRect = card.getBoundingClientRect();
      const rootRect = root.getBoundingClientRect();
      onInlinePlanVisibilityChange({
        key: currentPlan.identity,
        visible: cardRect.bottom > rootRect.top && cardRect.top < rootRect.bottom && cardRect.right > rootRect.left && cardRect.left < rootRect.right
      });
    };
    reportVisibility();

    if (typeof IntersectionObserver !== "undefined") {
      const observer = new IntersectionObserver(reportVisibility, { root, threshold: 0 });
      observer.observe(card);
      return () => observer.disconnect();
    }

    root.addEventListener("scroll", reportVisibility, { passive: true });
    window.addEventListener("resize", reportVisibility);
    const resizeObserver = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(reportVisibility);
    resizeObserver?.observe(root);
    resizeObserver?.observe(card);
    return () => {
      root.removeEventListener("scroll", reportVisibility);
      window.removeEventListener("resize", reportVisibility);
      resizeObserver?.disconnect();
    };
  }, [currentPlan?.identity, currentPlan?.sourceItemId, onInlinePlanVisibilityChange, planTimelineItems, renderedRowsKey]);

  useEffect(() => {
    setOpenGallery(undefined);
  }, [sessionId]);

  useEffect(() => {
    if (openGallery === undefined || galleryImages.some((image) => image.id === openGallery.imageId)) return;
    setOpenGallery(undefined);
  }, [galleryImages, openGallery]);

  const captureViewportAnchor = useCallback((): void => {
    const node = scrollRef.current;
    if (node === null) return;
    const viewportTop = node.getBoundingClientRect().top;
    const rows = node.querySelectorAll<HTMLElement>(MEASURED_TIMELINE_ROW);
    for (const row of rows) {
      const rect = row.getBoundingClientRect();
      if (rect.bottom <= viewportTop + 0.5) continue;
      const itemId = row.dataset.timelineItemId;
      if (itemId !== undefined) viewportAnchorRef.current = { itemId, offset: rect.top - viewportTop };
      return;
    }
  }, []);

  const onWorkGroupHeaderToggle = useCallback((header: HTMLButtonElement, openingCompletedGroup: boolean): void => {
    workGroupAnchorRef.current = undefined;
    const viewport = scrollRef.current;
    if (!openingCompletedGroup || viewport === null || !navigationDocumentActiveRef.current || !followingRef.current
      || restoreAnchorRef.current !== undefined || scrollbarDragRef.current !== undefined || !viewport.contains(header)) return;
    const viewportRect = viewport.getBoundingClientRect();
    const headerRect = header.getBoundingClientRect();
    if (headerRect.bottom <= viewportRect.top || headerRect.top >= viewportRect.bottom) return;
    workGroupAnchorRef.current = {
      header,
      viewport,
      offset: headerRect.top - viewportRect.top,
      expiresAt: performance.now() + WORK_GROUP_ANCHOR_MS,
      tail: itemsRef.current.at(-1)
    };
  }, []);

  const getWorkGroupAnchor = useCallback((viewport: HTMLDivElement): TimelineWorkGroupAnchor | undefined => {
    const anchor = workGroupAnchorRef.current;
    if (anchor === undefined) return undefined;
    if (anchor.viewport !== viewport || !viewport.contains(anchor.header) || !followingRef.current
      || restoreAnchorRef.current !== undefined || anchor.tail !== itemsRef.current.at(-1) || performance.now() >= anchor.expiresAt) {
      workGroupAnchorRef.current = undefined;
      return undefined;
    }
    return anchor;
  }, []);

  const requestEarlier = useCallback((): boolean => {
    if (!hasEarlier || historyLoading || loadEarlierInFlightRef.current) return false;
    captureViewportAnchor();
    const anchor = viewportAnchorRef.current;
    const firstItemId = itemsRef.current[0]?.id;
    if (!followingRef.current && anchor !== undefined && firstItemId !== undefined) {
      restoreAnchorRef.current = { ...anchor, earlierPage: { firstItemId, loadingObserved: false, merged: false } };
    }
    loadEarlierInFlightRef.current = true;
    void onLoadEarlier().catch(() => {
      // The owning shell renders the durable history error and retry action.
    }).finally(() => {
      loadEarlierInFlightRef.current = false;
    });
    return true;
  }, [captureViewportAnchor, hasEarlier, historyLoading, onLoadEarlier]);

  useEffect(() => {
    const budget = messageNavBackfillBudgetRef.current;
    if (!shouldBackfillMessageNav({
      enabled: messageNavRailEnabled,
      entryCount: messageNavEntries.length,
      hasEarlier,
      historyLoading,
      ...(historyError === undefined ? {} : { historyError }),
      rounds: budget.rounds
    })) return;

    const scheduledSessionId = sessionId;
    return scheduleMessageNavBackfill(() => {
      const currentBudget = messageNavBackfillBudgetRef.current;
      if (currentBudget.sessionId !== scheduledSessionId) return;
      if (requestEarlier()) {
        messageNavBackfillBudgetRef.current = consumeMessageNavBackfillRound(currentBudget);
      }
    });
  }, [hasEarlier, historyError, historyLoading, messageNavEntries.length, messageNavRailEnabled, requestEarlier, sessionId]);

  const saveViewport = useCallback((nextFollowing = followingRef.current, nextUnreadCount = unreadCountRef.current): void => {
    if (viewportOwnerRef.current !== viewportOwnerKey) return;
    const currentItems = itemsRef.current;
    const added = countUnreadTimelineItems(knownUnreadItemIdsRef.current, maximumSequenceRef.current, currentItems, nextFollowing);
    knownUnreadItemIdsRef.current = timelineUnreadItemIds(currentItems);
    const currentMaximum = maximumTimelineSequence(currentItems);
    if (currentMaximum !== undefined && (maximumSequenceRef.current === undefined || currentMaximum > maximumSequenceRef.current)) maximumSequenceRef.current = currentMaximum;
    const reconciledUnreadCount = nextFollowing ? 0 : nextUnreadCount + added;
    unreadCountRef.current = reconciledUnreadCount;
    const anchor = restoreAnchorRef.current ?? viewportAnchorRef.current;
    const node = scrollRef.current;
    if (nextFollowing) {
      nearBottomRef.current = true;
    } else if (node !== null && node.clientHeight > 0) {
      nearBottomRef.current = isTimelineNearBottom(node.scrollHeight - node.scrollTop - node.clientHeight);
    }
    const nearBottom = nearBottomRef.current;
    timelineViewports.save(viewportOwnerKey, {
      ...(anchor === undefined ? {} : { anchorItemId: anchor.itemId }),
      anchorOffset: anchor?.offset ?? 0,
      historyOwnerKey: restoreAnchorRef.current?.historyOwnerKey ?? historyOwnerKeyRef.current,
      following: nextFollowing,
      nearBottom,
      unreadCount: reconciledUnreadCount
    }, currentItems);
  }, [viewportOwnerKey]);

  const writeScrollTop = useCallback((top: number, behavior: ScrollBehavior = "auto"): void => {
    const node = scrollRef.current;
    if (node === null || !navigationDocumentActiveRef.current) return;
    programmaticScrollUntilRef.current = performance.now() + (behavior === "smooth" ? 500 : 50);
    node.scrollTo({ top, behavior });
    previousScrollTopRef.current = node.scrollTop;
    if (viewportFrameRef.current !== undefined) cancelAnimationFrame(viewportFrameRef.current);
    const owner = navigationOwnerRef.current;
    const generation = navigationGenerationRef.current;
    viewportFrameRef.current = requestAnimationFrame(() => {
      if (!navigationDocumentActiveRef.current || navigationOwnerRef.current !== owner || navigationGenerationRef.current !== generation) return;
      viewportFrameRef.current = undefined;
      // A virtual-row estimate can still settle after this frame. Keep the
      // durable reading anchor until measurement has corrected its offset.
      if (followingRef.current || viewportAnchorRef.current === undefined) captureViewportAnchor();
    });
  }, [captureViewportAnchor]);

  const cancelTimelineNavigation = useCallback((retireCurrentFocus = true): void => {
    navigationGenerationRef.current += 1;
    deletionReadingRequestRef.current = undefined;
    workGroupAnchorRef.current = undefined;
    const focus = retireCurrentFocus ? focusRequestRef.current : undefined;
    if (focus !== undefined) handledFocusRequestRef.current = focus.requestId;
    activeFocusRequestRef.current = undefined;
    pendingSearchFocusRef.current = undefined;
    if (navigationFrameRef.current !== undefined) {
      cancelAnimationFrame(navigationFrameRef.current);
      navigationFrameRef.current = undefined;
    }
    if (viewportFrameRef.current !== undefined) {
      cancelAnimationFrame(viewportFrameRef.current);
      viewportFrameRef.current = undefined;
    }
    if (focusTimerRef.current !== undefined) {
      clearTimeout(focusTimerRef.current);
      focusTimerRef.current = undefined;
    }
    const node = scrollRef.current;
    if (node !== null && performance.now() < programmaticScrollUntilRef.current) {
      node.scrollTo({ top: node.scrollTop, behavior: "auto" });
    }
    programmaticScrollUntilRef.current = 0;
  }, []);

  useLayoutEffect(() => {
    const owner = navigationOwnerRef.current;
    return () => {
      if (navigationOwnerRef.current !== owner) {
        const focus = activeFocusRequestRef.current;
        if (focus !== undefined) handledFocusRequestRef.current = focus.requestId;
        setFocusedItemId(undefined);
        if (restoreAnchorRef.current?.earlierPage !== undefined) restoreAnchorRef.current = undefined;
      }
      touchYRef.current = undefined;
      cancelTimelineNavigation(false);
    };
  }, [cancelTimelineNavigation, ownerKey, sessionId]);

  useEffect(() => {
    const view = scrollRef.current?.ownerDocument.defaultView;
    if (view === null || view === undefined) return;
    const onPageHide = (): void => {
      navigationDocumentActiveRef.current = false;
      touchYRef.current = undefined;
      if (restoreAnchorRef.current?.earlierPage !== undefined) restoreAnchorRef.current = undefined;
      cancelTimelineNavigation();
      setFocusedItemId(undefined);
    };
    const onPageShow = (): void => { navigationDocumentActiveRef.current = true; };
    view.addEventListener("pagehide", onPageHide);
    view.addEventListener("pageshow", onPageShow);
    return () => {
      view.removeEventListener("pagehide", onPageHide);
      view.removeEventListener("pageshow", onPageShow);
      touchYRef.current = undefined;
      cancelTimelineNavigation(false);
    };
  }, [cancelTimelineNavigation]);

  const setTimelineFollowing = useCallback((next: boolean): void => {
    followingRef.current = next;
    setFollowing(next);
    if (!next) {
      topPinnedRef.current = undefined;
      setTopPinned(undefined);
    }
    if (next) {
      unreadCountRef.current = 0;
      setUnreadCount(0);
    }
    saveViewport(next, next ? 0 : unreadCountRef.current);
  }, [saveViewport, setFollowing, setUnreadCount]);

  useLayoutEffect(() => {
    const node = scrollRef.current;
    const view = node?.ownerDocument.defaultView;
    if (node === null || view === undefined || view === null || !pageSearchOpen || timelineEmpty) return;
    const onFindScroll = (event: Event): void => {
      if (!navigationDocumentActiveRef.current || !(event instanceof view.CustomEvent) || !(event.detail instanceof view.Range)) return;
      const range = event.detail;
      const row = range.startContainer.parentElement?.closest("[data-message-client-id]");
      if (row === undefined || row === null || !node.contains(row) || !row.contains(range.endContainer)) return;
      const text = range.getBoundingClientRect();
      const viewport = node.getBoundingClientRect();
      if (text.top >= viewport.top && text.bottom <= viewport.bottom) return;
      cancelTimelineNavigation();
      setFocusedItemId(undefined);
      restoreAnchorRef.current = undefined;
      viewportAnchorRef.current = undefined;
      setTimelineFollowing(false);
      // The Find surface performs the actual range scroll immediately after
      // this event. Its scroll event must not request an earlier history page.
      writeScrollTop(node.scrollTop);
    };
    node.addEventListener(PAGE_SEARCH_SCROLL_EVENT, onFindScroll);
    return () => node.removeEventListener(PAGE_SEARCH_SCROLL_EVENT, onFindScroll);
  }, [cancelTimelineNavigation, ownerKey, pageSearchOpen, sessionId, setTimelineFollowing, timelineEmpty, writeScrollTop]);

  const jumpToMessageNavEntry = useCallback((itemId: string): void => {
    const node = scrollRef.current;
    if (node === null || !navigationDocumentActiveRef.current) return;
    const index = findTimelineRenderItemIndex(renderItems, itemId);
    if (index < 0) return;
    cancelTimelineNavigation();
    setFocusedItemId(undefined);
    const generation = navigationGenerationRef.current;
    const owner = navigationOwnerRef.current;
    restoreAnchorRef.current = undefined;
    setTimelineFollowing(false);
    programmaticScrollUntilRef.current = performance.now() + 650;
    positionVirtualRow(index, "start");
    let attempts = 0;
    const align = (): void => {
      if (!navigationDocumentActiveRef.current || navigationOwnerRef.current !== owner || navigationGenerationRef.current !== generation) return;
      navigationFrameRef.current = undefined;
      const current = scrollRef.current;
      if (current !== node || !itemsRef.current.some((item) => item.id === itemId)) return;
      const anchor = [...current.querySelectorAll<HTMLElement>("[data-message-client-id]")]
        .find((candidate) => candidate.dataset.messageClientId === itemId);
      if (anchor === undefined && attempts < 2) {
        attempts += 1;
        navigationFrameRef.current = requestAnimationFrame(align);
        return;
      }
      if (anchor === undefined) return;
      const anchorRect = anchor.getBoundingClientRect();
      const row = anchor.closest<HTMLElement>(".timeline__row");
      const rowOffset = 12 + (row?.getBoundingClientRect().top ?? anchorRect.top) - anchorRect.top;
      const nextScrollTop = Math.max(0, current.scrollTop + anchorRect.top - current.getBoundingClientRect().top - 12);
      writeScrollTop(nextScrollTop, timelineJumpBehavior(reducedMotion));
      viewportAnchorRef.current = { itemId: row?.dataset.timelineItemId ?? itemId, offset: rowOffset };
    };
    navigationFrameRef.current = requestAnimationFrame(align);
  }, [cancelTimelineNavigation, positionVirtualRow, reducedMotion, renderItems, setTimelineFollowing, writeScrollTop]);
  const previousMessageEntry = previousMessageJump.displayId === null
    ? undefined
    : messageNavEntries.find((entry) => entry.id === previousMessageJump.displayId);
  const jumpToPreviousMessage = useCallback((): void => {
    const id = previousMessageJump.displayId;
    if (id === null) return;
    previousMessageJump.suppressAfterClick();
    jumpToMessageNavEntry(id);
  }, [jumpToMessageNavEntry, previousMessageJump.displayId, previousMessageJump.suppressAfterClick]);

  const pinToLatest = useCallback((behavior: ScrollBehavior = "auto", fromUser = false): boolean => {
    const node = scrollRef.current;
    if (node === null) return false;
    const drag = scrollbarDragRef.current;
    if (drag?.node === node && drag.owner === navigationOwnerRef.current) return false;
    workGroupAnchorRef.current = undefined;
    const reply = currentReplyRef.current;
    if (fromUser) explicitBottomRef.current = reply?.key;
    let bounds: { top: number; bottom: number; questionTop?: number } | undefined;
    if (reply && explicitBottomRef.current !== reply.key) {
      const rows = [...node.querySelectorAll<HTMLElement>(MEASURED_TIMELINE_ROW)];
      const first = rows.find(row => row.dataset.timelineItemId === reply.first)?.getBoundingClientRect();
      const last = reply.first === reply.last ? first : rows.find(row => row.dataset.timelineItemId === reply.last)?.getBoundingClientRect();
      const question = reply.question === undefined ? undefined : rows.find(row => row.dataset.timelineItemId === reply.question)?.getBoundingClientRect();
      if (first && first.height > 0) bounds = { top: first.top, bottom: Math.max(first.bottom, last?.bottom ?? first.bottom),
        ...(question && question.height > 0 ? { questionTop: question.top } : {}) };
    }
    const pin = resolveTimelineReplyPin(node.scrollHeight, node.clientHeight, node.scrollTop, node.getBoundingClientRect().top, bounds, reply?.bottomInset);
    const anchored = pin.atReplyStart ? reply?.key : undefined;
    topPinnedRef.current = anchored;
    setTopPinned(anchored);
    if (Math.abs(pin.top - node.scrollTop) < 0.5) return false;
    writeScrollTop(pin.top, behavior);
    return true;
  }, [writeScrollTop]);

  const observeScrollbarMovement = useCallback((node: HTMLDivElement): boolean => {
    const drag = scrollbarDragRef.current;
    if (drag === undefined || drag.node !== node || drag.owner !== navigationOwnerRef.current || !navigationDocumentActiveRef.current) return false;
    const scrollDelta = node.scrollTop - drag.previousScrollTop;
    drag.previousScrollTop = node.scrollTop;
    previousScrollTopRef.current = node.scrollTop;
    if (scrollDelta === 0) return true;
    restoreAnchorRef.current = undefined;
    const upwardDelta = scrollDelta < 0 ? Math.min(scrollDelta, node.scrollTop - drag.startScrollTop) : scrollDelta;
    const distanceFromEnd = node.scrollHeight - node.scrollTop - node.clientHeight;
    const reachedEnd = scrollDelta > 0 && shouldRepinTimelineOnDownIntent({ distanceFromEnd });
    if (reachedEnd) explicitBottomRef.current = currentReplyRef.current?.key;
    if (followingRef.current && (topPinnedRef.current !== undefined && !reachedEnd
      || shouldUnpinTimelineOnScrollbarDrag({ scrollDelta: upwardDelta }) && shouldUnpinTimelineOnUpIntent(node))) setTimelineFollowing(false);
    const nextFollowing = reachedEnd
      || resolveTimelineFollowingOnScroll({ wasFollowing: followingRef.current, distanceFromEnd, scrollDelta });
    if (nextFollowing !== followingRef.current) setTimelineFollowing(nextFollowing);
    captureViewportAnchor();
    saveViewport(nextFollowing, nextFollowing ? 0 : unreadCountRef.current);
    return true;
  }, [captureViewportAnchor, saveViewport, setTimelineFollowing]);

  const timelineHasItems = items.length > 0;
  useLayoutEffect(() => {
    const node = scrollRef.current;
    const view = node?.ownerDocument.defaultView;
    if (node === null || view === null || view === undefined) return;
    const document = node.ownerDocument;
    const owner = navigationOwnerRef.current;
    const content = contentRef.current;
    const originalMinHeight = content?.style.minHeight ?? "";
    let contentFloor: string | undefined;
    let active = true;
    const suppressScrollbarAdjustment = (): boolean => false;
    const releaseScrollbarAdjustment = (): void => {
      if (virtualizer.shouldAdjustScrollPositionOnItemSizeChange === suppressScrollbarAdjustment) {
        virtualizer.shouldAdjustScrollPositionOnItemSizeChange = undefined;
      }
      if (content !== null && contentFloor !== undefined && content.style.minHeight === contentFloor) {
        content.style.minHeight = originalMinHeight;
        contentFloor = undefined;
      }
    };
    const isCurrent = (): boolean => active && navigationOwnerRef.current === owner && scrollRef.current === node;
    const endScrollbarDrag = (resumePin = true): void => {
      const drag = scrollbarDragRef.current;
      if (!isCurrent() || drag?.owner !== owner || drag.node !== node) return;
      if (resumePin) observeScrollbarMovement(node);
      scrollbarDragRef.current = undefined;
      releaseScrollbarAdjustment();
      if (resumePin && !document.hidden && followingRef.current) pinToLatest();
    };
    const onMouseDown = (event: MouseEvent): void => {
      if (!isCurrent() || !navigationDocumentActiveRef.current || document.hidden || !isTimelineVerticalScrollbarPress({
        button: event.button,
        targetIsRoot: event.target === node,
        offsetX: event.offsetX,
        clientWidth: node.clientWidth,
        scrollHeight: node.scrollHeight,
        clientHeight: node.clientHeight
      })) return;
      cancelTimelineNavigation();
      setFocusedItemId(undefined);
      previousScrollTopRef.current = node.scrollTop;
      scrollbarDragRef.current = { owner, node, startScrollTop: node.scrollTop, previousScrollTop: node.scrollTop };
      // A transiently smaller virtual extent would let the browser clamp its
      // native scroll position before the incoming tail grows. Keep that floor
      // while the user owns the thumb, without writing a scroll offset.
      if (content !== null) {
        contentFloor = `${node.scrollHeight}px`;
        content.style.minHeight = contentFloor;
      }
      virtualizer.shouldAdjustScrollPositionOnItemSizeChange = suppressScrollbarAdjustment;
    };
    const onMouseMove = (event: MouseEvent): void => {
      if (!isCurrent()) return;
      if ((event.buttons & 1) === 0) endScrollbarDrag();
      else observeScrollbarMovement(node);
    };
    const onMouseUp = (event: MouseEvent): void => { if (event.button === 0) endScrollbarDrag(); };
    const onCancel = (): void => { endScrollbarDrag(); };
    const onVisibilityChange = (): void => { if (document.hidden) endScrollbarDrag(false); };
    const onPageHide = (): void => { endScrollbarDrag(false); };
    node.addEventListener("mousedown", onMouseDown);
    view.addEventListener("mousemove", onMouseMove);
    view.addEventListener("mouseup", onMouseUp);
    view.addEventListener("pointercancel", onCancel);
    view.addEventListener("blur", onCancel);
    view.addEventListener("pagehide", onPageHide);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      active = false;
      node.removeEventListener("mousedown", onMouseDown);
      view.removeEventListener("mousemove", onMouseMove);
      view.removeEventListener("mouseup", onMouseUp);
      view.removeEventListener("pointercancel", onCancel);
      view.removeEventListener("blur", onCancel);
      view.removeEventListener("pagehide", onPageHide);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (scrollbarDragRef.current?.owner === owner && scrollbarDragRef.current.node === node) scrollbarDragRef.current = undefined;
      releaseScrollbarAdjustment();
    };
  }, [cancelTimelineNavigation, observeScrollbarMovement, ownerKey, pinToLatest, sessionId, timelineHasItems, virtualizer]);

  useLayoutEffect(() => {
    if (!following || items.length === 0) return;
    pinToLatest();
  }, [following, items.length, lastItem?.id, pinToLatest, replyKey, viewportOwnerKey]);

  useLayoutEffect(() => {
    if (followLatestSignalRef.current === followLatestSignal) return;
    followLatestSignalRef.current = followLatestSignal;
    cancelTimelineNavigation();
    setFocusedItemId(undefined);
    restoreAnchorRef.current = undefined;
    setTimelineFollowing(true);
    if (items.length > 0) pinToLatest("auto", true);
  }, [cancelTimelineNavigation, followLatestSignal, items.length, pinToLatest, setTimelineFollowing]);

  useEffect(() => {
    saveViewport(followingRef.current, unreadCountRef.current);
    setUnreadCount(unreadCountRef.current);
  }, [items, saveViewport, setUnreadCount]);

  useLayoutEffect(() => {
    const previous = previousHistoryRef.current;
    previousHistoryRef.current = { owner: historyOwnerKey, items };
    if (focusRequest !== undefined || shareSelection !== undefined || pageSearchOpen || messageNavRailEnabled) {
      deletionReadingRequestRef.current = undefined;
      return;
    }
    if (historyDeletion === undefined || previous === undefined || previous.owner === historyOwnerKey
      || previous.owner !== historyDeletion.previousHistoryOwnerKey || followingRef.current || partnerPresentation
      || scrollbarDragRef.current !== undefined || !navigationDocumentActiveRef.current) return;
    const anchor = viewportAnchorRef.current;
    if (anchor === undefined) return;
    const index = previous.items.findIndex((item) => item.id === anchor.itemId);
    const eventId = previous.items[index]?.sourceEventId;
    if (eventId === undefined || !historyDeletion.deletedEventIds.includes(eventId)) return;
    const deleted = new Set(historyDeletion.deletedEventIds);
    const isNeighbor = (item: TimelineItemView): boolean => (item.kind === "user" || item.kind === "assistant")
      && item.streaming !== true && item.sourceEventId !== undefined && !deleted.has(item.sourceEventId);
    const neighbor = previous.items.slice(index + 1).find(isNeighbor) ?? previous.items.slice(0, index).reverse().find(isNeighbor);
    if (neighbor?.sourceEventId === undefined) return;
    const request = {};
    deletionReadingRequestRef.current = request;
    const currentOwner = navigationOwnerRef.current;
    const finish = (): void => {
      if (deletionReadingRequestRef.current === request) deletionReadingRequestRef.current = undefined;
    };
    const adopt = (): boolean => {
      if (deletionReadingRequestRef.current !== request || navigationOwnerRef.current !== currentOwner
        || historyOwnerKeyRef.current !== historyOwnerKey || !navigationDocumentActiveRef.current) return false;
      finish();
      restoreAnchorRef.current = { itemId: neighbor.id, offset: anchor.offset };
      if (followingRef.current) setTimelineFollowing(false);
      return true;
    };
    if (items.some((item) => item.id === neighbor.id && item.sourceEventId === neighbor.sourceEventId)) adopt();
    else void historyDeletion.readNeighbor(neighbor.id, neighbor.sourceEventId, adopt).then(finish, finish);
  }, [focusRequest, historyDeletion, historyOwnerKey, items, messageNavRailEnabled, pageSearchOpen, partnerPresentation, setTimelineFollowing, shareSelection]);

  const alignMergedHistoryPage = useCallback((node: HTMLDivElement): void => {
    const pending = restoreAnchorRef.current;
    if (pending?.earlierPage?.merged !== true || scrollbarDragRef.current !== undefined) return;
    const row = [...node.querySelectorAll<HTMLElement>(MEASURED_TIMELINE_ROW)]
      .find((candidate) => timelineRowContains(candidate, pending.itemId));
    if (row === undefined) return;
    const offset = row.getBoundingClientRect().top - node.getBoundingClientRect().top;
    restoreAnchorRef.current = undefined;
    viewportAnchorRef.current = { itemId: pending.itemId, offset: pending.offset };
    if (Math.abs(offset - pending.offset) >= 0.5) writeScrollTop(Math.max(0, node.scrollTop + offset - pending.offset));
    saveViewport();
  }, [saveViewport, writeScrollTop]);

  useLayoutEffect(() => {
    const desired = restoreAnchorRef.current;
    const node = scrollRef.current;
    if (desired === undefined || node === null || scrollbarDragRef.current !== undefined) return;
    const pendingInitialHistory = desired.historyOwnerKey !== undefined;
    if (items.length === 0 && !pendingInitialHistory) return;
    const earlierPage = desired.earlierPage;
    if (earlierPage !== undefined && !earlierPage.merged) {
      if (historyLoading) {
        earlierPage.loadingObserved = true;
        return;
      }
      if (!earlierPage.loadingObserved && loadEarlierInFlightRef.current) return;
      const previousFirstIndex = items.findIndex((item) => item.id === earlierPage.firstItemId);
      if (historyError !== undefined || previousFirstIndex <= 0) {
        if (earlierPage.loadingObserved || previousFirstIndex < 0) restoreAnchorRef.current = undefined;
        return;
      }
      earlierPage.merged = true;
    }
    const sameHistory = !pendingInitialHistory || desired.historyOwnerKey === historyOwnerKey;
    const index = sameHistory ? findTimelineRenderItemIndex(renderItems, desired.itemId) : -1;
    if (index < 0) {
      if (pendingInitialHistory && sameHistory && historyLoading) return;
      restoreAnchorRef.current = undefined;
      if (pendingInitialHistory) {
        viewportAnchorRef.current = undefined;
        captureViewportAnchor();
        saveViewport();
      }
      return;
    }
    const row = [...node.querySelectorAll<HTMLElement>(MEASURED_TIMELINE_ROW)].find((candidate) => timelineRowContains(candidate, desired.itemId));
    if (row === undefined) {
      programmaticScrollUntilRef.current = performance.now() + 100;
      positionVirtualRow(index, "start");
      return;
    }
    const currentOffset = row.getBoundingClientRect().top - node.getBoundingClientRect().top;
    const nextScrollTop = Math.max(0, node.scrollTop + currentOffset - desired.offset);
    if (earlierPage !== undefined) {
      if (Math.abs(nextScrollTop - node.scrollTop) >= 0.5) writeScrollTop(nextScrollTop);
      const owner = navigationOwnerRef.current;
      const generation = navigationGenerationRef.current;
      if (navigationFrameRef.current !== undefined) cancelAnimationFrame(navigationFrameRef.current);
      navigationFrameRef.current = requestAnimationFrame(() => {
        navigationFrameRef.current = undefined;
        if (navigationDocumentActiveRef.current && navigationOwnerRef.current === owner
          && navigationGenerationRef.current === generation && scrollRef.current === node && restoreAnchorRef.current === desired) {
          alignMergedHistoryPage(node);
        }
      });
      return;
    }
    restoreAnchorRef.current = undefined;
    viewportAnchorRef.current = desired;
    if (Math.abs(nextScrollTop - node.scrollTop) >= 0.5) writeScrollTop(nextScrollTop);
    else captureViewportAnchor();
  }, [alignMergedHistoryPage, captureViewportAnchor, historyError, historyLoading, historyOwnerKey, items, positionVirtualRow, renderItems, renderedRowsKey, saveViewport, viewportOwnerKey, writeScrollTop]);

  useLayoutEffect(() => {
    if (focusRequest === undefined) {
      if (activeFocusRequestRef.current !== undefined) cancelTimelineNavigation(false);
      return;
    }
    if (!navigationDocumentActiveRef.current || handledFocusRequestRef.current === focusRequest.requestId) return;
    if (activeFocusRequestRef.current?.requestId !== focusRequest.requestId || activeFocusRequestRef.current.itemId !== focusRequest.itemId) {
      cancelTimelineNavigation(false);
      setFocusedItemId(undefined);
      activeFocusRequestRef.current = focusRequest;
    }
    const index = findTimelineRenderItemIndex(renderItems, focusRequest.itemId);
    if (index < 0) return;
    const node = scrollRef.current;
    if (node === null) return;
    const row = [...node.querySelectorAll<HTMLElement>("[data-timeline-item-id]")]
      .find((candidate) => timelineRowContains(candidate, focusRequest.itemId));
    if (row === undefined) {
      programmaticScrollUntilRef.current = performance.now() + 100;
      positionVirtualRow(index, "center");
      return;
    }
    handledFocusRequestRef.current = focusRequest.requestId;
    restoreAnchorRef.current = undefined;
    setTimelineFollowing(false);
    const rowRect = row.getBoundingClientRect();
    const viewportRect = node.getBoundingClientRect();
    const nextScrollTop = Math.max(
      0,
      node.scrollTop + rowRect.top - viewportRect.top - Math.max(0, (node.clientHeight - rowRect.height) / 2)
    );
    const rowOffset = rowRect.top - viewportRect.top + node.scrollTop
      - Math.min(nextScrollTop, Math.max(0, node.scrollHeight - node.clientHeight));
    writeScrollTop(nextScrollTop, timelineJumpBehavior(reducedMotion));
    viewportAnchorRef.current = { itemId: row.dataset.timelineItemId ?? focusRequest.itemId, offset: rowOffset };
    pendingSearchFocusRef.current = focusRequest.itemId;
    setFocusedItemId(focusRequest.itemId);
    if (focusTimerRef.current !== undefined) clearTimeout(focusTimerRef.current);
    const generation = navigationGenerationRef.current;
    const owner = navigationOwnerRef.current;
    focusTimerRef.current = setTimeout(() => {
      if (!navigationDocumentActiveRef.current || navigationOwnerRef.current !== owner || navigationGenerationRef.current !== generation) return;
      focusTimerRef.current = undefined;
      setFocusedItemId((current) => current === focusRequest.itemId ? undefined : current);
    }, 2_400);
  }, [cancelTimelineNavigation, focusRequest, items, ownerKey, positionVirtualRow, reducedMotion, renderItems, renderedRowsKey, sessionId, setTimelineFollowing, writeScrollTop]);

  useLayoutEffect(() => {
    const itemId = pendingSearchFocusRef.current;
    if (itemId === undefined || focusedItemId !== itemId || !navigationDocumentActiveRef.current) return;
    // Wait for the commit that makes the highlighted row focusable.
    const row = scrollRef.current?.querySelector<HTMLElement>(".timeline__row.is-search-focus[tabindex='-1']");
    if (row?.isConnected !== true || !timelineRowContains(row, itemId)) return;
    pendingSearchFocusRef.current = undefined;
    row.focus({ preventScroll: true });
  }, [focusRequest?.requestId, focusedItemId, renderedRowsKey]);

  useEffect(() => {
    const content = contentRef.current;
    const node = scrollRef.current;
    if (content === null || node === null || typeof ResizeObserver === "undefined") return;
    const owner = navigationOwnerRef.current;
    let active = true;
    let frame: number | undefined;
    const observer = new ResizeObserver(() => {
      if (!active || navigationOwnerRef.current !== owner || scrollbarDragRef.current !== undefined) return;
      if (frame !== undefined) cancelAnimationFrame(frame);
      const generation = navigationGenerationRef.current;
      const scheduledWorkGroupAnchor = workGroupAnchorRef.current;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        if (!active || !navigationDocumentActiveRef.current || navigationOwnerRef.current !== owner || navigationGenerationRef.current !== generation || scrollbarDragRef.current !== undefined) return;
        if (scrollRef.current !== node) return;
        // A pending disclosure resize gives way to a newer input.
        if (scheduledWorkGroupAnchor !== undefined && scheduledWorkGroupAnchor !== workGroupAnchorRef.current) return;
        const workGroupAnchor = getWorkGroupAnchor(node);
        if (workGroupAnchor !== undefined) {
          const offset = workGroupAnchor.header.getBoundingClientRect().top - node.getBoundingClientRect().top;
          const delta = offset - workGroupAnchor.offset;
          if (Math.abs(delta) >= 0.5) writeScrollTop(Math.max(0, node.scrollTop + delta));
          captureViewportAnchor();
          saveViewport();
          return;
        }
        if (restoreAnchorRef.current?.earlierPage?.merged === true) {
          alignMergedHistoryPage(node);
          return;
        }
        if (followingRef.current) {
          if (!pinToLatest()) { captureViewportAnchor(); saveViewport(); }
          return;
        }
        const anchor = viewportAnchorRef.current;
        let anchorOffsetDelta = 0;
        if (anchor !== undefined) {
          const viewportTop = node.getBoundingClientRect().top;
          for (const row of node.querySelectorAll<HTMLElement>(MEASURED_TIMELINE_ROW)) {
            if (row.dataset.timelineItemId !== anchor.itemId) continue;
            anchorOffsetDelta = row.getBoundingClientRect().top - viewportTop - anchor.offset;
            break;
          }
        }
        const nextScrollTop = resolveTimelineResizeScrollTop({
          following: false,
          currentScrollTop: node.scrollTop,
          scrollHeight: node.scrollHeight,
          clientHeight: node.clientHeight,
          anchorOffsetDelta
        });
        if (Math.abs(nextScrollTop - node.scrollTop) >= 0.5) writeScrollTop(nextScrollTop);
        else {
          captureViewportAnchor();
          saveViewport();
        }
      });
    });
    observer.observe(node);
    observer.observe(content);
    for (const row of content.querySelectorAll<HTMLElement>(MEASURED_TIMELINE_ROW)) observer.observe(row);
    return () => {
      active = false;
      if (frame !== undefined) cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [alignMergedHistoryPage, captureViewportAnchor, getWorkGroupAnchor, measuredRowsKey, ownerKey, pinToLatest, saveViewport, sessionId, writeScrollTop]);

  useEffect(() => () => {
    if (viewportOwnerRef.current !== viewportOwnerKey) return;
    captureViewportAnchor();
    saveViewport();
    if (focusTimerRef.current !== undefined) clearTimeout(focusTimerRef.current);
  }, [captureViewportAnchor, saveViewport, viewportOwnerKey]);

  useEffect(() => {
    const node = scrollRef.current;
    if (node === null || historyError !== undefined) return;
    if (!shouldLoadEarlierTimeline({ scrollTop: node.scrollTop, hasEarlier, loading: historyLoading })) return;
    if (node.scrollHeight > node.clientHeight + 56) return;
    requestEarlier();
  }, [hasEarlier, historyError, historyLoading, items.length, requestEarlier]);

  useEffect(() => {
    const earlierPage = restoreAnchorRef.current?.earlierPage;
    if (!historyLoading && (historyError !== undefined || !hasEarlier) && earlierPage !== undefined && !earlierPage.merged) {
      restoreAnchorRef.current = undefined;
    }
  }, [hasEarlier, historyError, historyLoading]);

  const onScroll = (): void => {
    const node = scrollRef.current;
    if (node === null) return;
    const currentScrollTop = node.scrollTop;
    const nextNearHistoryStart = currentScrollTop <= 56;
    setNearHistoryStart((current) => current === nextNearHistoryStart ? current : nextNearHistoryStart);
    if (observeScrollbarMovement(node)) {
      if (historyError === undefined && shouldLoadEarlierTimeline({ scrollTop: currentScrollTop, hasEarlier, loading: historyLoading })) requestEarlier();
      return;
    }
    const scrollDelta = currentScrollTop - previousScrollTopRef.current;
    previousScrollTopRef.current = currentScrollTop;
    if (getWorkGroupAnchor(node) !== undefined || performance.now() < programmaticScrollUntilRef.current
      || scrollDelta === 0 && !followingRef.current && viewportAnchorRef.current !== undefined) {
      if (followingRef.current || viewportAnchorRef.current === undefined) captureViewportAnchor();
      saveViewport();
      return;
    }
    const distanceFromEnd = node.scrollHeight - currentScrollTop - node.clientHeight;
    const movedFromReplyStart = topPinnedRef.current !== undefined && Math.abs(scrollDelta) > 1;
    const nextFollowing = movedFromReplyStart ? scrollDelta > 0 && shouldRepinTimelineOnDownIntent({ distanceFromEnd }) : resolveTimelineFollowingOnScroll({
      wasFollowing: followingRef.current,
      distanceFromEnd,
      scrollDelta
    });
    if (nextFollowing && (movedFromReplyStart || !followingRef.current)) explicitBottomRef.current = currentReplyRef.current?.key;
    if (nextFollowing !== followingRef.current) setTimelineFollowing(nextFollowing);
    captureViewportAnchor();
    const pendingRestore = restoreAnchorRef.current;
    if (scrollDelta !== 0 && pendingRestore !== undefined) {
      const earlierPage = pendingRestore.earlierPage;
      if (earlierPage !== undefined) {
        const anchor = viewportAnchorRef.current;
        restoreAnchorRef.current = nextFollowing || anchor === undefined ? undefined : { ...anchor, earlierPage };
      } else if (pendingRestore.historyOwnerKey !== undefined) {
        restoreAnchorRef.current = undefined;
      }
    }
    saveViewport(nextFollowing, nextFollowing ? 0 : unreadCountRef.current);
    if (historyError === undefined && shouldLoadEarlierTimeline({ scrollTop: currentScrollTop, hasEarlier, loading: historyLoading })) requestEarlier();
  };

  const stopFollowingForUpIntent = (node: HTMLElement): void => {
    if (followingRef.current && shouldUnpinTimelineOnUpIntent(node)) setTimelineFollowing(false);
  };

  const resumeFollowingForDownIntent = (): void => {
    explicitBottomRef.current = currentReplyRef.current?.key;
    if (followingRef.current) return;
    cancelTimelineNavigation();
    setFocusedItemId(undefined);
    restoreAnchorRef.current = undefined;
    setTimelineFollowing(true);
  };

  const retireWorkGroupAnchorForScroll = (): void => {
    if (workGroupAnchorRef.current === undefined) return;
    workGroupAnchorRef.current = undefined;
    programmaticScrollUntilRef.current = 0;
  };

  const releaseReplyStartForReading = (): void => {
    // Let the next native scroll choose the anchor, even while the reply is being remeasured.
    programmaticScrollUntilRef.current = 0;
    restoreAnchorRef.current = undefined;
    viewportAnchorRef.current = undefined;
    if (viewportFrameRef.current !== undefined) cancelAnimationFrame(viewportFrameRef.current);
    viewportFrameRef.current = undefined;
    setTimelineFollowing(false);
  };

  const handleTimelineWheelIntent = (deltaY: number, deltaX = 0, target: EventTarget | null = null): void => {
    const node = scrollRef.current;
    if (node === null || !navigationDocumentActiveRef.current || deltaY === 0) return;
    const nestedCanScroll = deltaY < 0 ? hasNestedTimelineScrollerThatCanMoveUp : hasNestedTimelineScrollerThatCanMoveDown;
    if (nestedCanScroll(node, target)) return;
    deletionReadingRequestRef.current = undefined;
    retireWorkGroupAnchorForScroll();
    if (restoreAnchorRef.current?.earlierPage !== undefined) programmaticScrollUntilRef.current = 0;
    if (deltaY < 0) {
      if (followingRef.current && shouldUnpinTimelineOnWheel({ deltaX, deltaY, scrollHeight: node.scrollHeight, clientHeight: node.clientHeight })) {
        if (topPinnedRef.current !== undefined) releaseReplyStartForReading();
        else setTimelineFollowing(false);
      }
      if (historyError === undefined && shouldLoadEarlierTimeline({ scrollTop: node.scrollTop, hasEarlier, loading: historyLoading })) requestEarlier();
      return;
    }
    if (shouldRepinTimelineOnWheel({
      deltaX,
      deltaY,
      distanceFromEnd: node.scrollHeight - node.scrollTop - node.clientHeight
    })) resumeFollowingForDownIntent();
    else if (topPinnedRef.current !== undefined && Math.abs(deltaY) >= Math.abs(deltaX)) releaseReplyStartForReading();
  };

  useAppInputTimelineOwner(scrollRef, ownerKey, (deltaY) => {
    const node = scrollRef.current;
    if (node === null) return;
    const y = Math.max(-240, Math.min(240, deltaY));
    handleTimelineWheelIntent(y, 0, node);
    node.scrollBy({ left: 0, top: y, behavior: "instant" });
  });

  useEffect(() => {
    const node = scrollRef.current;
    if (node === null) return;
    const scroll = (event: Event): void => {
      if (!(event instanceof CustomEvent)) return;
      const value = event.detail as { x?: unknown; y?: unknown } | undefined;
      if (typeof value?.x !== "number" || typeof value.y !== "number" || !Number.isFinite(value.x) || !Number.isFinite(value.y)) return;
      const x = Math.max(-240, Math.min(240, value.x));
      const y = Math.max(-240, Math.min(240, value.y));
      handleTimelineWheelIntent(y, x, node);
      node.scrollBy({ left: x, top: y, behavior: "instant" });
    };
    node.addEventListener(GAMEPAD_SCROLL_EVENT, scroll);
    return () => node.removeEventListener(GAMEPAD_SCROLL_EVENT, scroll);
  });

  if (timelineEmpty) {
    return (
      <div className="timeline-shell" style={{ "--timeline-bottom-inset": `${Math.max(0, bottomInset)}px` } as CSSProperties}>
        <div ref={bindScrollRoot} className="timeline timeline--empty" data-timeline-session-id={sessionId} data-selection-quote-context="" aria-busy={historyLoading || undefined} aria-label={t("timeline.label")} tabIndex={0}>
          {derivationOrigin !== undefined && <SessionDerivationMarker origin={derivationOrigin} onOpen={onOpenDerivationOrigin} t={t} />}
          <div className="timeline-welcome">
            <div className="timeline-welcome__mark">{historyError === undefined ? <Sparkles aria-hidden="true" /> : <AlertCircle aria-hidden="true" />}</div>
            {historyLoading ? (
              <><Spinner label={t("timeline.loadingEarlier")} /><h2>{t("timeline.loadingEarlier")}</h2></>
            ) : historyError !== undefined ? (
              <><h2>{t("timeline.historyUnavailable")}</h2><p>{historyError}</p><Button tone="secondary" onClick={requestEarlier}><RotateCcw aria-hidden="true" />{t("common.retry")}</Button></>
            ) : (
              <><h2>{t("session.noMessages")}</h2><p>{t("timeline.welcome")}</p>{hasEarlier && <Button tone="ghost" onClick={requestEarlier}>{t("timeline.loadEarlier")}</Button>}</>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <TimelinePartnerDelegationContext.Provider value={partnerDelegationContext}>
    <TimelineSubagentContext.Provider value={subagentContext}>
    <AudioArtworkContext.Provider value={artworkGateway}>
    <TimelineImageGalleryContext.Provider value={galleryContext}>
    <TimelinePersonalizationContext.Provider value={personalizationContext}>
    <div className={cx("timeline-shell", partnerPresentation && "timeline-shell--partner")} style={{ "--timeline-bottom-inset": `${Math.max(0, bottomInset)}px` } as CSSProperties}>
      {partnerPresentation && partnerConversation.readFailed && <div className="partner-read-error" role="status"><span>{t("partners.markReadFailed")}</span><Button tone="ghost" onClick={partnerConversation.retryRead}>{t("common.retry")}</Button></div>}
      {(historyLoading || historyError !== undefined || nearHistoryStart && hasEarlier) && (
        <div className={cx("timeline-history", historyError !== undefined && "timeline-history--error")} role={historyError === undefined ? "status" : "alert"}>
          {historyLoading ? (
            <><Spinner label={t("timeline.loadingEarlier")} /><span>{t("timeline.loadingEarlier")}</span></>
          ) : historyError !== undefined ? (
            <><AlertCircle aria-hidden="true" /><span title={historyError}>{t("timeline.historyUnavailable")}</span><Button tone="ghost" onClick={requestEarlier}><RotateCcw aria-hidden="true" />{t("common.retry")}</Button></>
          ) : (
            <Button tone="ghost" onClick={requestEarlier}>{t("timeline.loadEarlier")}</Button>
          )}
        </div>
      )}
      <div
        ref={bindScrollRoot}
        className="timeline"
        onCopy={copyTimelineSelection}
        data-timeline-session-id={sessionId}
        data-selection-quote-context=""
        onScroll={onScroll}
        onWheel={(event) => {
          if (event.ctrlKey || event.metaKey) return;
          handleTimelineWheelIntent(event.deltaY, event.deltaX, event.target);
        }}
        onKeyDown={(event) => {
          if (event.defaultPrevented || isEditableTimelineKeyboardTarget(event.target)) return;
          if (!TIMELINE_HISTORY_NAVIGATION_KEYS.has(event.key)) {
            if (TIMELINE_FORWARD_SCROLL_KEYS.has(event.key)) deletionReadingRequestRef.current = undefined;
            if (topPinnedRef.current !== undefined && TIMELINE_FORWARD_SCROLL_KEYS.has(event.key)
              && !hasNestedTimelineScrollerThatCanMoveDown(event.currentTarget, event.target)) {
              if (event.key === "End") {
                event.preventDefault();
                pinToLatest(timelineJumpBehavior(reducedMotion), true);
              } else releaseReplyStartForReading();
            }
            if (workGroupAnchorRef.current !== undefined && TIMELINE_FORWARD_SCROLL_KEYS.has(event.key)) {
              const nestedCanScroll = event.key === " " && event.shiftKey ? hasNestedTimelineScrollerThatCanMoveUp : hasNestedTimelineScrollerThatCanMoveDown;
              if (!nestedCanScroll(event.currentTarget, event.target)) retireWorkGroupAnchorForScroll();
            }
            return;
          }
          if (event.key === "PageUp" && hasNestedTimelineScrollerThatCanMoveUp(event.currentTarget, event.target)) return;
          cancelTimelineNavigation();
          setFocusedItemId(undefined);
          restoreAnchorRef.current = undefined;
          stopFollowingForUpIntent(event.currentTarget);
          if (event.key === "Home" && event.target === event.currentTarget
              && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
            // Virtual-row corrections can interrupt native animated Home
            // before it reaches the history boundary.
            event.preventDefault();
            // Let the resulting scroll record the newly chosen reading position.
            viewportAnchorRef.current = undefined;
            writeScrollTop(0);
          }
          if (historyError === undefined && shouldLoadEarlierTimeline({ scrollTop: event.currentTarget.scrollTop, hasEarlier, loading: historyLoading })) requestEarlier();
        }}
        onTouchStart={(event) => { touchYRef.current = navigationDocumentActiveRef.current && event.touches.length === 1 ? event.touches[0]?.clientY : undefined; }}
        onTouchMove={(event) => {
          if (!navigationDocumentActiveRef.current || event.touches.length !== 1) {
            touchYRef.current = undefined;
            return;
          }
          const currentY = event.touches[0]?.clientY;
          if (currentY !== undefined && touchYRef.current !== undefined && Math.abs(currentY - touchYRef.current) > TIMELINE_TOUCH_UP_INTENT_THRESHOLD_PX) {
            deletionReadingRequestRef.current = undefined;
          }
          if (currentY !== undefined && touchYRef.current !== undefined && currentY > touchYRef.current + TIMELINE_TOUCH_UP_INTENT_THRESHOLD_PX) {
            touchYRef.current = currentY;
            if (hasNestedTimelineScrollerThatCanMoveUp(event.currentTarget, event.target)) return;
            retireWorkGroupAnchorForScroll();
            stopFollowingForUpIntent(event.currentTarget);
            if (historyError === undefined && shouldLoadEarlierTimeline({ scrollTop: event.currentTarget.scrollTop, hasEarlier, loading: historyLoading })) requestEarlier();
            return;
          }
          if (currentY !== undefined && touchYRef.current !== undefined && touchYRef.current - currentY > TIMELINE_TOUCH_UP_INTENT_THRESHOLD_PX) {
            touchYRef.current = currentY;
            if (hasNestedTimelineScrollerThatCanMoveDown(event.currentTarget, event.target)) return;
            retireWorkGroupAnchorForScroll();
            if (shouldRepinTimelineOnDownIntent({ distanceFromEnd: event.currentTarget.scrollHeight - event.currentTarget.scrollTop - event.currentTarget.clientHeight })) resumeFollowingForDownIntent();
            else if (topPinnedRef.current !== undefined) releaseReplyStartForReading();
          }
        }}
        onTouchEnd={() => { touchYRef.current = undefined; }}
        onTouchCancel={() => { touchYRef.current = undefined; }}
        aria-label={t("timeline.label")}
        tabIndex={0}
      >
        <div ref={contentRef} className="timeline__virtual" style={{ height: `${virtualizer.getTotalSize() + Math.max(0, bottomInset)}px` }}>
          {virtualRows.map((virtualRow) => {
            const renderItem = renderItems[virtualRow.index];
            if (renderItem === undefined) return null;
            const focused = focusedItemId !== undefined && renderItem.childIds.includes(focusedItemId);
            const searchOnly = isSearchOnlyRow(virtualRow.index);
            const editing = renderItem.type === "item" && currentEdit?.messageId === renderItem.item.id
              && (currentEdit.sourceEventId === renderItem.item.sourceEventId
                || currentEdit.stoppedSource !== undefined && isPersistedStopEditSource(currentEdit.stoppedSource, renderItem.item))
              ? currentEdit : undefined;
            return (
              <div
                key={renderItem.key}
                ref={searchOnly ? bindPageSearchTextRow : measureTimelineRow}
                data-index={virtualRow.index}
                data-timeline-item-id={renderItem.key}
                data-timeline-item-ids={renderItem.childIds.join(" ")}
                data-timeline-search-only={searchOnly ? "" : undefined}
                className={cx("timeline__row", focused && "is-search-focus")}
                tabIndex={focused ? -1 : undefined}
                aria-current={focused ? "true" : undefined}
                aria-hidden={searchOnly || undefined}
                inert={searchOnly || undefined}
                style={{ transform: `translateY(${virtualRow.start}px)`, clipPath: searchOnly ? "inset(100%)" : undefined }}
              >
                {!searchOnly && (renderItem.unloadedGapBefore ? <div className="timeline-history-gap">
                  {historyLoading ? <span role="status">{t("timeline.loadingEarlier")}</span>
                    : <Button tone="ghost" onClick={requestEarlier}>{t("timeline.loadEarlier")}</Button>}
                </div> : renderItem.historyGapBefore !== undefined && <div className="timeline-history-gap" role="separator"><span>{t("timeline.historyGap")}</span></div>)}
                {partnerTimeGroups.has(renderItem.key) && <div className="partner-time-group"><time dateTime={new Date(partnerTimeGroups.get(renderItem.key)!).toISOString()}>{formatPartnerTimeGroup(partnerTimeGroups.get(renderItem.key)!, locale)}</time></div>}
                {firstPartnerUnread === renderItem.key && <div className="partner-unread-divider" role="separator"><span>{t("partners.unreadDivider")}</span></div>}
                <TimelineSearchOnly.Provider value={searchOnly}>{renderItem.type === "item"
                  ? <TimelineBlock sessionId={sessionId} sessionName={sessionName} item={renderItem.item} planAnimated={sessionActive} retryRunId={retryRunId} locale={locale} reducedMotion={reducedMotion} t={t} onRetry={onRetry} onRecovery={onRecovery} recoveryContext={recoveryContext} onArtifactUrl={loadArtifactUrl} onArtifactDownload={onArtifactDownload} onWorkspaceRewind={onWorkspaceRewind} onOpenGeneratedFile={onOpenGeneratedFile} onOpenTurnReview={onOpenTurnReview} onReobserveReview={onReobserveReview} onAddMessageToComposer={onAddMessageToComposer} onForkMessage={(canForkMessage?.(renderItem.item) ?? (resolveMessageForkTarget(renderItem.item) !== undefined)) ? onForkMessage : undefined} forkingMessageId={forkingMessageId} shareSelection={shareSelection} onStartShareSelection={onStartShareSelection} onToggleShareMessage={onToggleShareMessage} messageEdit={messageEdit}
                      editDraft={editing === undefined ? undefined : { value: editing.draft, update: draft => {
                        setEditingRow(previous => previous?.token === editing.token ? { ...previous, draft } : previous);
                      }}}
                      onEditMessage={beginInlineEdit}
                      onCancelEditMessage={() => setEditingRow(undefined)}
                      onSubmitEdit={messageEdit === undefined ? undefined : async (item, text) => {
                        await messageEdit.submit(item, text);
                        setEditingRow(previous => previous?.token === editing?.token ? undefined : previous);
                      }} onPreviewMessageRewind={onPreviewMessageRewind} canPreviewMessageRewind={canPreviewMessageRewind} rewindToStartSupported={rewindToStartSupported} onDeleteMessage={onDeleteMessage} messageDeleteBlockedReason={messageDeleteBlockedReason} showMessageActions={renderItem.item.kind !== "assistant" || (assistantMessageActions.has(renderItem.item.id) && !blockedAssistantForks.has(renderItem.item.id))} />
                  : renderItem.type === "work"
                    ? <WorkGroupBlock sessionId={sessionId} sessionName={sessionName} work={renderItem} retryRunId={retryRunId} locale={locale} reducedMotion={reducedMotion} t={t} onHeaderToggle={onWorkGroupHeaderToggle} onRetry={onRetry} onRecovery={onRecovery} recoveryContext={recoveryContext} onArtifactUrl={loadArtifactUrl} onArtifactDownload={onArtifactDownload} onWorkspaceRewind={onWorkspaceRewind} />
                    : <SessionDerivationMarker origin={renderItem.origin} onOpen={onOpenDerivationOrigin} t={t} />}</TimelineSearchOnly.Provider>
                {!searchOnly && !shareSelection && dispatches && renderItem.type === "item" && renderItem.item.kind === "assistant"
                  && dispatches.rows.has(renderItem.item.id) && onOpenDispatchedWorker
                  && <WorkerDispatchFooter key={JSON.stringify([dispatches.owner, renderItem.item.id])} api={dispatches.api}
                    rows={dispatches.rows.get(renderItem.item.id)!} zh={locale === "zh-CN"} onOpen={onOpenDispatchedWorker} />}
                {!searchOnly && memoryReads && renderItem.type === "item" && renderItem.item.kind === "assistant"
                  && renderItem.item.runId && assistantMessageActions.has(renderItem.item.id) && memoryReads.reads.has(renderItem.item.runId)
                  && <MemoryReadsFooter key={JSON.stringify([memoryReads.owner, renderItem.item.runId])} loaded={memoryReads}
                    sessionId={sessionId} runId={renderItem.item.runId} zh={locale === "zh-CN"} readOnly={!!shareSelection} />}
              </div>
            );
          })}
        </div>
      </div>
      {messageNavRailEnabled && <MessageNavRail entries={messageNavEntries} scrollRef={scrollRef} contentRef={contentRef} bottomOffset={bottomInset} resetKey={JSON.stringify([ownerKey, viewportOwnerKey])} estimateEntryTop={estimateMessageNavEntryTop} onWheelIntent={handleTimelineWheelIntent} onCoverageChange={setMessageNavRailCoversNavigation} onJump={jumpToMessageNavEntry} t={t} />}
      {previousMessageEntry !== undefined && !messageNavRailCoversNavigation && <PrevMessageJumpChip preview={previousMessageEntry.preview} label={t("timeline.jumpPreviousQuestion", { preview: previousMessageEntry.preview })} onClick={jumpToPreviousMessage} />}
      {onAddSelectionToComposer !== undefined && shareSelection === undefined && <SelectionQuoteButton dismissOnCopy key={JSON.stringify([ownerKey, sessionId])} sessionId={sessionId} containerRef={scrollRef} label={t("timeline.addToChat")}
        onCommit={(quote) => onAddSelectionToComposer([quote])}
        renderSelectionActions={acquire => <ExtensionSelectionActions sessionId={sessionId} acquire={acquire} />}
        onCommitMessageRange={partnerConversation === undefined || partnerConversation.kind === "task" ? onAddSelectionToComposer : undefined}
        onAskSideChat={onAskSideChat} sideChatLabel={t("session.sideChat")} />}
      {(!following || topPinned !== undefined && topPinned === replyKey) && (
        <Button className="jump-latest" tone="secondary" aria-label={unreadCount > 0 ? `${t("timeline.jumpLatest")} (${unreadCount})` : t("timeline.jumpLatest")} onClick={() => { cancelTimelineNavigation(); setFocusedItemId(undefined); restoreAnchorRef.current = undefined; setTimelineFollowing(true); pinToLatest(timelineJumpBehavior(reducedMotion), true); }}>
          <ChevronDown aria-hidden="true" />{t("timeline.jumpLatest")}{unreadCount > 0 && <span className="jump-latest__count">{unreadCount}</span>}
        </Button>
      )}
      <div className="sr-only" aria-live="polite" aria-atomic="true">{lastItem?.streaming ? t("a11y.newActivity") : ""}</div>
    </div>
    {openGallery !== undefined && galleryImages.length > 0 && <TimelineImageLightbox key={openGallery.imageId} images={galleryImages} startImageId={openGallery.imageId} returnFocus={openGallery.trigger} t={t} loadUrl={loadArtifactUrl} onDownload={onArtifactDownload} {...(onWorkspaceImageToComposer === undefined ? {} : { onSendToChat: onWorkspaceImageToComposer })} onClose={() => setOpenGallery(undefined)} />}
    </TimelinePersonalizationContext.Provider>
    </TimelineImageGalleryContext.Provider>
    </AudioArtworkContext.Provider>
    </TimelineSubagentContext.Provider>
    </TimelinePartnerDelegationContext.Provider>
  );
}

export function SessionDerivationMarker({ origin, onOpen, t }: {
  readonly origin: NonNullable<SessionView["derivationOrigin"]>;
  readonly onOpen?: () => void;
  readonly t: Translator;
}): JSX.Element {
  const label = origin.kind === "fork" ? t("timeline.forkOrigin") : t("timeline.cloneOrigin");
  return (
    <div className="timeline-derivation-origin" role="note" aria-label={label} data-origin-kind={origin.kind}>
      <span className="timeline-derivation-origin__line" aria-hidden="true" />
      {onOpen === undefined
        ? <span className="timeline-derivation-origin__unavailable"><GitFork aria-hidden="true" /><span>{label}</span><small>{t("timeline.originUnavailable")}</small></span>
        : <button type="button" aria-label={t("timeline.openOrigin")} onClick={onOpen}><GitFork aria-hidden="true" /><span>{label}</span></button>}
      <span className="timeline-derivation-origin__line" aria-hidden="true" />
    </div>
  );
}

function WorkGroupBlock({ sessionId, sessionName, work, retryRunId, locale, reducedMotion, t, onHeaderToggle, onRetry, onRecovery, recoveryContext, onArtifactUrl, onArtifactDownload, onWorkspaceRewind }: { readonly sessionId: string; readonly sessionName: string; readonly work: TimelineWorkRenderItem; readonly retryRunId?: string; readonly locale: string; readonly reducedMotion: boolean; readonly t: Translator; readonly onHeaderToggle: (header: HTMLButtonElement, openingCompletedGroup: boolean) => void; readonly onRetry?: (error: ErrorView) => void; readonly onRecovery?: (error: ErrorView, action: ErrorRecoveryActionView) => void; readonly recoveryContext?: RecoveryActionContext; readonly onArtifactUrl: (blobId: string) => Promise<string>; readonly onArtifactDownload: OperationApi["downloadArtifact"]; readonly onWorkspaceRewind?: (workspaceId: string, changeSetId: string) => void }): JSX.Element {
  const expansionKey = `${sessionId}\u0000${work.key}`;
  const [expanded, setExpanded] = useState(() => workGroupExpansion.get(expansionKey) ?? false);
  const visibleChildren = expanded ? work.children : work.visibleChildren;
  const displayed = visibleChildren.length > 0;
  const toggleExpanded = (): void => {
    const next = !expanded;
    setExpanded(next);
    rememberWorkGroupExpansion(expansionKey, next);
  };
  return (
    <section className={cx("work-group", work.running && "work-group--running", displayed && "is-open")}>
      <button className="work-group__header" type="button" aria-expanded={displayed} onClick={(event) => {
        onHeaderToggle(event.currentTarget, !expanded && !work.running);
        toggleExpanded();
      }}>
        <CircleDotDashed aria-hidden="true" />
        <span className="work-group__heading"><strong>{work.running ? t("timeline.working") : t("timeline.workSummary")}</strong><small>{t("timeline.workSteps", { count: work.children.length })}</small></span>
        {work.running && <span className="thinking-pulse" aria-hidden="true" />}
        <ChevronDown className={cx("details-chevron", expanded && "is-expanded")} aria-hidden="true" />
      </button>
      {displayed && (
        <div className="work-group__children">
          {!expanded && work.hiddenChildCount > 0 && <button type="button" className="work-group__hidden" onClick={toggleExpanded}>{t("timeline.workHidden", { count: work.hiddenChildCount })}</button>}
          {visibleChildren.map((child) => (
            <div className="work-group__item" data-work-child-id={child.id} key={child.id}>
              <TimelineBlock sessionId={sessionId} sessionName={sessionName} item={child} retryRunId={retryRunId} locale={locale} reducedMotion={reducedMotion} t={t} onRetry={onRetry} onRecovery={onRecovery} recoveryContext={recoveryContext} onArtifactUrl={onArtifactUrl} onArtifactDownload={onArtifactDownload} onWorkspaceRewind={onWorkspaceRewind} />
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function TimelineBlock({ sessionId, sessionName, item, planAnimated = false, retryRunId, locale, reducedMotion, t, onRetry, onRecovery, recoveryContext, onArtifactUrl, onArtifactDownload, onWorkspaceRewind, onOpenGeneratedFile, onOpenTurnReview, onReobserveReview, onAddMessageToComposer, onForkMessage, forkingMessageId, shareSelection, onStartShareSelection, onToggleShareMessage, editDraft, messageEdit, onEditMessage, onCancelEditMessage, onSubmitEdit, onPreviewMessageRewind, canPreviewMessageRewind, rewindToStartSupported, onDeleteMessage, messageDeleteBlockedReason, showMessageActions = true }: { readonly sessionId: string; readonly sessionName: string; readonly item: TimelineItemView; readonly planAnimated?: boolean; readonly retryRunId?: string; readonly locale: string; readonly reducedMotion: boolean; readonly t: Translator; readonly onRetry?: (error: ErrorView) => void; readonly onRecovery?: (error: ErrorView, action: ErrorRecoveryActionView) => void; readonly recoveryContext?: RecoveryActionContext; readonly onArtifactUrl: (blobId: string) => Promise<string>; readonly onArtifactDownload: OperationApi["downloadArtifact"]; readonly onWorkspaceRewind?: (workspaceId: string, changeSetId: string) => void; readonly onOpenGeneratedFile?: (workspaceId: string, relativePath: string) => void; readonly onOpenTurnReview?: (changeSetId: string, relativePath?: string) => void; readonly onReobserveReview?: (reviewRunId: string) => Promise<void>; readonly onAddMessageToComposer?: (item: TimelineItemView) => void; readonly onForkMessage?: (item: TimelineItemView) => void; readonly forkingMessageId?: string; readonly shareSelection?: TimelineShareSelection; readonly onStartShareSelection?: (item: TimelineItemView) => void; readonly onToggleShareMessage?: (itemId: string, extendRange: boolean) => void; readonly editDraft?: ControlledUserMessageEditDraft; readonly messageEdit?: TimelineMessageEdit; readonly onEditMessage?: (item: TimelineItemView) => void; readonly onCancelEditMessage?: () => void; readonly onSubmitEdit?: TimelineMessageEdit["submit"]; readonly onPreviewMessageRewind?: (item: TimelineItemView) => void; readonly canPreviewMessageRewind?: (item: TimelineItemView) => boolean; readonly rewindToStartSupported?: boolean; readonly onDeleteMessage?: (item: TimelineItemView) => void; readonly messageDeleteBlockedReason?: string; readonly showMessageActions?: boolean }): JSX.Element {
  const { workspaceId } = useContext(TimelinePersonalizationContext);
  if (item.mcpApp !== undefined) return <McpAppCard card={item.mcpApp} locale={locale} t={t} />;
  if (item.extensionCard !== undefined) return <ExtensionCard card={item.extensionCard} t={t} />;
  if (item.partnerTaskReceipt !== undefined) return <PartnerTaskReceiptCard receipt={item.partnerTaskReceipt} createdAt={item.createdAt} locale={locale} />;
  if (item.externalHistoryImportBoundary !== undefined) {
    const copy = sessionImportBoundaryCopy(locale, item.externalHistoryImportBoundary);
    return <NoticeBlock item={item} icon={<FileOutput />} title={copy.title} detail={copy.detail} locale={locale} />;
  }
  if (item.inlinePlan !== undefined) return <InlinePlanCard plan={item.inlinePlan} animated={planAnimated} t={t} />;
  if (item.documentFiles !== undefined && item.kind !== "diff") return <GeneratedFilesCard documents={item.documentFiles} t={t}
    workspaceId={workspaceId} onDownload={onArtifactDownload} connectionOwner={onArtifactUrl}
    onOpenFile={workspaceId && onOpenGeneratedFile ? relativePath => onOpenGeneratedFile(workspaceId, relativePath) : undefined} />;
  switch (item.kind) {
    case "user": return <MessageBlock sessionId={sessionId} sessionName={sessionName} item={item} role="user" locale={locale} reducedMotion={reducedMotion} t={t} onArtifactUrl={onArtifactUrl} onArtifactDownload={onArtifactDownload} onAddMessageToComposer={onAddMessageToComposer} onForkMessage={onForkMessage} forking={forkingMessageId === item.id} shareSelection={shareSelection} onStartShareSelection={onStartShareSelection} onToggleShareMessage={onToggleShareMessage} editDraft={editDraft} editable={messageEdit?.messageId === item.id} stopRunningToEdit={messageEdit?.stopRunning}
      editBlockedReason={messageEdit?.blockedReason ?? (editDraft !== undefined && messageEdit?.messageId !== item.id ? t("timeline.editStale") : undefined)} onEdit={onEditMessage} onCancelEdit={onCancelEditMessage} onSubmitEdit={onSubmitEdit} onPreviewMessageRewind={onPreviewMessageRewind} canPreviewMessageRewind={canPreviewMessageRewind} rewindToStartSupported={rewindToStartSupported} onDeleteMessage={onDeleteMessage} messageDeleteBlockedReason={messageDeleteBlockedReason} showActions={showMessageActions} />;
    case "assistant": return <><MessageBlock sessionId={sessionId} sessionName={sessionName} item={item} role="assistant" locale={locale} reducedMotion={reducedMotion} t={t} onArtifactUrl={onArtifactUrl} onArtifactDownload={onArtifactDownload} onAddMessageToComposer={onAddMessageToComposer} onForkMessage={onForkMessage} forking={forkingMessageId === item.id} shareSelection={shareSelection} onStartShareSelection={onStartShareSelection} onToggleShareMessage={onToggleShareMessage} editable={false} onPreviewMessageRewind={onPreviewMessageRewind} canPreviewMessageRewind={canPreviewMessageRewind} rewindToStartSupported={rewindToStartSupported} onDeleteMessage={onDeleteMessage} messageDeleteBlockedReason={messageDeleteBlockedReason} showActions={showMessageActions} />
      {shareSelection === undefined && item.partnerPackageOpening !== undefined && <PartnerPackageStarters key={item.sourceEventId} item={item} t={t} />}</>;
    case "thinking": return <ThinkingBlock item={item} locale={locale} t={t} />;
    case "tool": return <ToolBlock item={item} locale={locale} t={t} onArtifactUrl={onArtifactUrl} onArtifactDownload={onArtifactDownload} />;
    case "toolResult": return <ToolBlock item={item} locale={locale} t={t} onArtifactUrl={onArtifactUrl} onArtifactDownload={onArtifactDownload} />;
    case "image": return <ArtifactBlock item={item} icon={<ImageIcon />} locale={locale} t={t} onArtifactUrl={onArtifactUrl} onArtifactDownload={onArtifactDownload} />;
    case "artifact": return <ArtifactBlock item={item} icon={<FileOutput />} locale={locale} t={t} onArtifactUrl={onArtifactUrl} onArtifactDownload={onArtifactDownload} />;
    case "diff": return <DiffBlock item={item} locale={locale} t={t} onArtifactUrl={onArtifactUrl} onArtifactDownload={onArtifactDownload} onWorkspaceRewind={onWorkspaceRewind} onOpenGeneratedFile={onOpenGeneratedFile} onOpenTurnReview={onOpenTurnReview} />;
    case "error": return <ErrorBlock item={item} locale={locale} t={t} onRetry={item.error?.runId === retryRunId ? onRetry : undefined} onRecovery={onRecovery} recoveryContext={recoveryContext} />;
    case "compaction": {
      const copy = compactionTimelineCopy(item, locale, t);
      return <NoticeBlock item={item} icon={<Brain />} title={copy.title} detail={copy.detail} locale={locale} />;
    }
    case "contextRebuild": return <ContextRebuildCard item={item} t={t} />;
    case "runtimeHandoff": return <RuntimeHandoffCard item={item} locale={locale} />;
    case "runtimeRecovery": return <RuntimeRecoveryBlock item={item} t={t} />;
    case "objective": return <ObjectiveLifecycleBlock item={item} locale={locale} t={t} />;
    case "interaction": return item.interaction?.kind === "question" && item.interaction.state === "resolved"
      ? <InteractionAnswerBlock item={item} t={t} />
      : <NoticeBlock item={item} icon={<ListChecks />} title={item.interaction?.state === "pending" ? t("timeline.inputRequired") : t("timeline.inputClosed")} locale={locale} accent />;
    case "background": return <BackgroundBlock item={item} locale={locale} t={t} />;
    case "review": return <ReviewCard item={item} t={t} onReobserveReview={onReobserveReview} />;
    case "status": return item.personalDevelopmentReport === undefined ? <StatusBlock item={item} locale={locale} /> : <PersonalDevelopmentReport report={item.personalDevelopmentReport} task={item.personalDevelopmentTask} t={t} />;
  }
}

const REVIEW_FAILURE_KEY: Record<NonNullable<NonNullable<TimelineItemView["review"]>["failureCode"]>, MessageKey> = {
  "no-visible-result": "review.noResult",
  "reviewer-closed": "review.failure.reviewerClosed",
  "cancelled-before-start": "review.failure.cancelledBeforeStart",
  interrupted: "review.failure.interrupted",
  "source-workspace-changed": "review.failure.sourceWorkspaceChanged",
  "source-conversation-changed": "review.failure.sourceConversationChanged",
  "source-files-changed": "review.failure.sourceFilesChanged",
  "artifact-changed": "review.failure.artifactChanged",
  "artifact-unavailable": "review.failure.artifactUnavailable",
  "provider-failed": "review.failure.providerFailed"
};

function PartnerPackageStarters({ item, t }: { readonly item: TimelineItemView; readonly t: Translator }): JSX.Element | null {
  const { onSendPartnerStarter } = useContext(TimelinePersonalizationContext);
  const searchOnly = useContext(TimelineSearchOnly);
  const [state, setState] = useState<"ready" | "sending" | "sent" | "failed">("ready");
  const sending = useRef(false);
  const opening = item.partnerPackageOpening, eventId = item.sourceEventId;
  if (searchOnly || !opening?.starterAvailable || !eventId || !onSendPartnerStarter || state === "sent") return null;
  const choose = async (text: string) => {
    if (sending.current) return;
    sending.current = true;
    setState("sending");
    try { setState(await onSendPartnerStarter(text, eventId) ? "sent" : "failed"); }
    catch { setState("failed"); }
    finally { sending.current = false; }
  };
  return <div className="partner-opening-options" role="group" aria-label={t("partners.openingStarterOptions")} aria-busy={state === "sending"}>
    {opening.starterOptions.map((option, index) => <Button key={index} type="button" disabled={state === "sending"}
      onClick={() => void choose(option)}>{option}</Button>)}
    {state === "failed" && <p className="inline-error" role="alert">{t("partners.openingStarterFailed")}</p>}
  </div>;
}

export function ReviewCard({ item, t, onReobserveReview }: { readonly item: TimelineItemView; readonly t: Translator; readonly onReobserveReview?: (reviewRunId: string) => Promise<void> }): JSX.Element {
  const [reobserving, setReobserving] = useState(false);
  const [reobserveFailed, setReobserveFailed] = useState(false);
  const reobserveFlightRef = useRef(false);
  const review = item.review;
  if (review === undefined) return <></>;
  const failure = review.failureCode === undefined
    ? t("review.noResult")
    : t(REVIEW_FAILURE_KEY[review.failureCode]);
  const canReobserve = review.state !== "running"
    && review.freshness !== "current"
    && onReobserveReview !== undefined;
  const reobserve = async (): Promise<void> => {
    if (!canReobserve || reobserveFlightRef.current) return;
    reobserveFlightRef.current = true;
    setReobserving(true);
    setReobserveFailed(false);
    try {
      await onReobserveReview(review.id);
    } catch {
      // Keep the last durable freshness and conclusion visible. A failed
      // observation must never be presented as current client-side.
      setReobserveFailed(true);
    } finally {
      reobserveFlightRef.current = false;
      setReobserving(false);
    }
  };
  return <article
    className="review-run-card"
    data-review-run-id={review.id}
    data-state={review.state}
    data-freshness={review.freshness}
  >
    <div className="review-run-card__header">
      {review.state === "running"
        ? <Spinner label={t("review.running")} />
        : review.state === "completed"
          ? <Check aria-hidden="true" />
          : <X aria-hidden="true" />}
      <strong>{t(review.state === "running" ? "review.running" : review.state === "completed" ? "review.completed" : "review.failed")}</strong>
      {review.freshness === "stale" && <span className="review-run-card__freshness">{t("review.stale")}</span>}
      {review.freshness === "unavailable" && <span className="review-run-card__freshness">{t("review.freshnessUnavailable")}</span>}
      {canReobserve && <button type="button" disabled={reobserving} aria-busy={reobserving} onClick={() => { void reobserve(); }}><RotateCcw aria-hidden="true" />{t(reobserving ? "review.reobserving" : "review.reobserve")}</button>}
      {review.reviewerSessionId !== undefined && <button type="button" onClick={() => {
        window.location.hash = reviewTaskHash(review.reviewerSessionId ?? "");
      }}>{t("review.openTask")}<ArrowRight aria-hidden="true" /></button>}
    </div>
    {review.state === "running" && <p className="review-run-card__hint">{t("review.readOnlyHint")}</p>}
    {review.freshness === "stale" && <p className="review-run-card__stale">{t("review.staleHint")}</p>}
    {reobserveFailed && <p className="review-run-card__reobserve-error" role="alert">{t("review.reobserveFailed")}</p>}
    {review.state === "failed" && <p className="review-run-card__failure">{failure}</p>}
    {review.state === "completed" && review.result !== undefined && <div className="review-run-card__result markdown">
      <StreamingMarkdown text={review.result} streaming={false} t={t} />
    </div>}
  </article>;
}

export function reviewTaskHash(reviewerSessionId: string): string {
  return `#/tasks/${encodeURIComponent(reviewerSessionId)}`;
}

export function CollapsibleUserMessageContent({ measureText, automation = false, children, t }: {
  readonly measureText: string;
  readonly automation?: boolean;
  readonly children: ReactNode;
  readonly t: Translator;
}): JSX.Element {
  const threshold = automation ? AUTOMATION_USER_MESSAGE_VISUAL_LINE_THRESHOLD : undefined;
  const measurementEnabled = mayExceedUserMessageLineThreshold(measureText, threshold);
  const { mirrorRef, shouldCollapse } = useUserMessageAutoCollapse(measureText, measurementEnabled, threshold);
  const [expanded, setExpanded] = useState(false);
  const contentId = useId();
  const collapsed = shouldCollapse && !expanded;

  return (
    <>
      <div id={contentId} className={cx("message-user__content", automation && "is-automation", collapsed && "is-collapsed")}>{children}</div>
      {measurementEnabled && <div ref={mirrorRef} className="message-user__collapse-mirror" aria-hidden="true">{measureText}</div>}
      {shouldCollapse && (
        <button
          type="button"
          className="message-user__collapse-toggle"
          aria-controls={contentId}
          aria-expanded={expanded}
          onClick={() => setExpanded((current) => !current)}
        >
          {t(expanded ? "timeline.collapseLongMessage" : "timeline.expandLongMessage")}
          {expanded ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
        </button>
      )}
    </>
  );
}

export function AutomationOriginBadge({ automationOrigin, t }: {
  readonly automationOrigin: NonNullable<TimelineItemView["automationOrigin"]>;
  readonly t: Translator;
}): JSX.Element {
  const { scheduleProfile } = useContext(TimelinePersonalizationContext);
  const label = automationOrigin.scheduleName === undefined
    ? t("timeline.automationSent")
    : t("timeline.automationSentNamed", { name: automationOrigin.scheduleName });
  return <button
    type="button"
    className="message-user__automation-origin"
    title={t("timeline.automationViewTask")}
    onClick={() => {
      const suffix = scheduleProfile === undefined
        ? ""
        : `&profile=${encodeURIComponent(scheduleProfile.profileId)}&server=${encodeURIComponent(scheduleProfile.serverId)}`;
      window.location.hash = `#/schedules?focus=${encodeURIComponent(automationOrigin.scheduleId)}${suffix}`;
    }}
  ><Timer aria-hidden="true" /><span>{label}</span></button>;
}

function MessageBlock({ sessionId, sessionName, item, role, locale, reducedMotion, t, onArtifactUrl, onArtifactDownload, onAddMessageToComposer, onForkMessage, forking, shareSelection, onStartShareSelection, onToggleShareMessage, editDraft, editable, stopRunningToEdit, editBlockedReason, onEdit, onCancelEdit, onSubmitEdit, onPreviewMessageRewind, canPreviewMessageRewind, rewindToStartSupported, onDeleteMessage, messageDeleteBlockedReason, showActions }: { readonly sessionId: string; readonly sessionName: string; readonly item: TimelineItemView; readonly role: "user" | "assistant"; readonly locale: string; readonly reducedMotion: boolean; readonly t: Translator; readonly onArtifactUrl: (blobId: string) => Promise<string>; readonly onArtifactDownload: OperationApi["downloadArtifact"]; readonly onAddMessageToComposer?: (item: TimelineItemView) => void; readonly onForkMessage?: (item: TimelineItemView) => void; readonly forking: boolean; readonly shareSelection?: TimelineShareSelection; readonly onStartShareSelection?: (item: TimelineItemView) => void; readonly onToggleShareMessage?: (itemId: string, extendRange: boolean) => void; readonly editDraft?: ControlledUserMessageEditDraft; readonly editable: boolean; readonly stopRunningToEdit?: boolean; readonly editBlockedReason?: string; readonly onEdit?: (item: TimelineItemView) => void; readonly onCancelEdit?: () => void; readonly onSubmitEdit?: TimelineMessageEdit["submit"]; readonly onPreviewMessageRewind?: (item: TimelineItemView) => void; readonly canPreviewMessageRewind?: (item: TimelineItemView) => boolean; readonly rewindToStartSupported?: boolean; readonly onDeleteMessage?: (item: TimelineItemView) => void; readonly messageDeleteBlockedReason?: string; readonly showActions: boolean }): JSX.Element {
  const personalization = useContext(TimelinePersonalizationContext);
  const searchOnly = useContext(TimelineSearchOnly);
  const referenceActions = useMemo<TimelineReferenceActions>(() => ({
    ownerKey: personalization.ownerKey,
    sessionId,
    t,
    sourceKey: JSON.stringify([item.id, item.sourceEventId, item.text, item.inputMentions, item.mentionRanges]),
    workspaceId: personalization.workspaceId,
    ...(personalization.workspacePathStyle === undefined ? {} : { workspacePathStyle: personalization.workspacePathStyle }),
    onReadArtifact: personalization.onReadArtifact,
    renderArtifactPreview: (artifact, trigger, onClose) => <TimelineArtifactReferencePreview
      artifact={artifact} trigger={trigger} ownerKey={personalization.ownerKey} t={t}
      onArtifactUrl={onArtifactUrl} onArtifactDownload={onArtifactDownload} onClose={onClose} />,
    ...(personalization.onOpenHttpLink === undefined ? {} : { onOpenHttpLink: personalization.onOpenHttpLink }),
    ...(personalization.onOpenWorkspaceHtml === undefined ? {} : { onOpenWorkspaceHtml: personalization.onOpenWorkspaceHtml }),
    onDownloadWorkspaceDirectory: personalization.onDownloadWorkspaceDirectory,
    ...(personalization.onLoadWorkspaceAsset === undefined ? {} : { onLoadWorkspaceAsset: personalization.onLoadWorkspaceAsset }),
    ...(personalization.onWorkspaceImageToComposer === undefined ? {} : { onWorkspaceImageToComposer: personalization.onWorkspaceImageToComposer })
  }), [item.id, item.sourceEventId, item.text, item.inputMentions, item.mentionRanges, onArtifactUrl, onArtifactDownload, personalization.ownerKey, personalization.workspaceId, personalization.onReadArtifact, personalization.onLoadWorkspaceAsset, personalization.onOpenHttpLink, personalization.onOpenWorkspaceHtml, personalization.onDownloadWorkspaceDirectory, personalization.onWorkspaceImageToComposer, sessionId, t]);
  const text = item.text ?? "";
  const displayText = role === "assistant" && item.streaming !== true ? stripObjectiveVerdict(text) : text;
  const inputMentions = item.userInputAccepted === true ? item.inputMentions ?? [] : [];
  const inputRanges = validSentInputMentionRanges(text, inputMentions, item.userInputAccepted === true ? item.mentionRanges ?? [] : []);
  const sourceSegments = selectionQuoteTextSourceSegments(text, item.quotesEncoded === true);
  const renderedMentions = new Set<number>();
  const quotedUserMessage = role === "user"
    ? parseSelectionQuoteMessage(text, item.quotesEncoded === true)
    : { segments: [{ kind: "text" as const, text }], quotes: [], body: text };
  const actionText = role === "user" ? visibleSelectionQuoteMessageText(text, item.quotesEncoded === true) : text;
  const hasPastedTextRanges = role === "user" && (item.pastedTextRanges?.length ?? 0) > 0;
  const pastedTextSegments = useMemo(() => hasPastedTextRanges
    ? buildSentPastedTextMessageSegments(text, item.quotesEncoded === true, item.pastedTextRanges)
    : [], [hasPastedTextRanges, item.pastedTextRanges, item.quotesEncoded, text]);
  const userMeasureText = hasPastedTextRanges
    ? projectSentPastedTextMessageBody(text, item.quotesEncoded === true, item.pastedTextRanges)
    : quotedUserMessage.body;
  const partnerConversation = usePartnerConversation();
  const partner = partnerConversation?.partner;
  const quoted = item.userInputAccepted && item.replyQuote && partnerConversation?.kind === 'partner' && partnerConversation.showReplyQuotes !== false ? item.replyQuote : undefined;
  const originalQuote = quoted ? personalization.messageById?.(quoted.messageId) : undefined;
  const quoteText = quoted ? originalQuote
    ? partnerReplyQuoteExcerpt(originalQuote.kind === 'assistant' ? richAnswerText(originalQuote.text ?? '') : originalQuote.text ?? '')
      || originalQuote.attachments?.[0]?.fileName || originalQuote.attachments?.[0]?.title || ''
    : quoted.excerpt : '';
  const taskSource = role === "user" && item.userInputAccepted && !item.sharedTaskAuthor ? item.taskMessageSource : undefined;
  const participant = role === "user" && item.sharedTaskAuthor
    ? taskParticipantDisplayName(item.sharedTaskAuthor, sessionId) ?? t("timeline.sharedParticipant")
    : taskSource ? taskMessageSourceLabel(taskSource, locale === "zh-CN") : undefined;
  const roleLabel = role === "user" ? participant ?? t("timeline.you") : partner?.displayName ?? t("timeline.agent");
  const selectionActive = shareSelection !== undefined;
  const openSender = !searchOnly && !selectionActive && taskSource && !taskSource.groupReply && !taskSource.senderDeviceId && taskSource.senderSessionId !== sessionId
    ? personalization.resolveTaskSender?.(taskSource.senderSessionId) : undefined;
  const letterKey = !searchOnly && !selectionActive && taskSource && !taskSource.groupReply && !taskSource.groupReplyUnavailable
    && partnerConversation?.kind === "partner" && partnerConversation.confirmed
    ? JSON.stringify([partnerConversation.ownerKey, sessionId, item.id, item.sourceEventId]) : undefined;
  const [expandedLetter, setExpandedLetter] = useState<string>();
  const folded = letterKey !== undefined && expandedLetter !== letterKey;
  const quoteBody = !searchOnly && !item.streaming && !item.samplingInterrupted && item.sourceEventId !== undefined
    && item.partnerPrivateOrigin === undefined ? "" : undefined;
  const shareable = item.streaming !== true && (displayText.trim().length > 0 || (item.attachments?.length ?? 0) > 0);
  const shareSelected = selectionActive && shareSelection.selectedIds.has(item.id);
  const selectionControl = selectionActive && shareable && onToggleShareMessage !== undefined
    ? <MessageSelectionControl item={item} selected={shareSelection.selectedIds.has(item.id)} roleLabel={roleLabel} t={t} onToggle={onToggleShareMessage} />
    : null;
  const attachments = !searchOnly && (item.attachments?.length ?? 0) > 0
    ? <div className="message-attachments" aria-label={t("timeline.attachments")}>{item.attachments?.map((attachment, index) => <MessageAttachment artifact={attachment} galleryId={timelineMessageAttachmentGalleryId(item.id, attachment.id, index)} t={t} onArtifactUrl={onArtifactUrl} onArtifactDownload={onArtifactDownload} key={`${attachment.id}:${index}`} />)}</div>
    : null;
  let pastedTextSegmentIndex = 0;
  const userMessageSegments = quotedUserMessage.segments.map((segment, index) => {
    if (segment.kind === "quote") return <SelectionQuoteChip quote={segment.quote} key={`${item.id}:quote:${index}`} />;
    const source = sourceSegments[pastedTextSegmentIndex];
    const projected = pastedTextSegments[pastedTextSegmentIndex];
    pastedTextSegmentIndex += 1;
    const rangesForText = (value: string, offset: number) => {
      const start = source === undefined || text.slice(source.sourceStart, source.sourceEnd) !== segment.text ? undefined : source.sourceStart + offset;
      return start === undefined || inputRanges === undefined ? [] : inputRanges.filter((range) => range.start >= start && range.end <= start + value.length)
        .map((range) => ({ ...range, start: range.start - start, end: range.end - start }));
    };
    let tokenStart = 0;
    for (const token of projected?.tokens ?? [{ kind: "text", text: segment.text }]) {
      if (token.kind === "text") for (const range of rangesForText(token.text, tokenStart)) renderedMentions.add(range.mentionIndex);
      tokenStart += token.text.length;
    }
    const renderText = (value: string, offset: number): ReactNode => <SentMessageReferenceText text={value}
      inputMentions={inputMentions} mentionRanges={rangesForText(value, offset)} actions={referenceActions} />;
    return projected === undefined
      ? <span key={`${item.id}:text:${index}`}>{renderText(segment.text, 0)}</span>
      : <SentPastedTextInline ownerKey={JSON.stringify([personalization.ownerKey, sessionId, item.id, item.sourceEventId, index])} segment={projected} t={t} renderText={renderText} key={`${item.id}:text:${index}`} />;
  });
  if (role === "user" && item.partnerPrivateOrigin !== undefined) return <div className="partner-private-receipt" role="note">
    <button type="button" disabled={partnerConversation?.editable !== true || partner?.id !== item.partnerPrivateOrigin.recipientPartnerId}
      onClick={() => partnerConversation?.openPrivateThread(item.partnerPrivateOrigin!.threadId)}>
      <MessageSquarePlus aria-hidden="true" />{t("partners.privateMessageFrom", { name: item.partnerPrivateOrigin.senderDisplayName })}
    </button>
  </div>;
  if (role === "user") {
    if (!searchOnly && !selectionActive && editDraft !== undefined && onCancelEdit !== undefined && onSubmitEdit !== undefined) {
      return <article className="message-user message-user--editing" data-user-msg-id={item.id} data-message-client-id={item.id} {...(shareable ? { [RENDERED_SHARE_MESSAGE_ATTRIBUTE]: item.id } : {})} aria-label={roleLabel}><div className="message-user__stack">{item.automationOrigin !== undefined && <AutomationOriginBadge automationOrigin={item.automationOrigin} t={t} />}
        <UserMessageEditBox sendShortcut={personalization.composerSendShortcut} initialText={quotedUserMessage.body} draft={editDraft} t={t} onCancel={onCancelEdit}
          blockedReason={editBlockedReason} onSubmit={(value) => onSubmitEdit(item, value)} /></div></article>;
    }
    return (
      <RenderedShareSelectionContext.Provider value={shareSelected}>
      <article className={cx("message-user", selectionActive && "is-share-selecting")} data-user-msg-id={item.id} data-message-client-id={item.id} {...(shareable ? { [RENDERED_SHARE_MESSAGE_ATTRIBUTE]: item.id } : {})} data-selection-quote-message-id={item.id} data-selection-quote-source-event-id={item.sourceEventId} data-selection-quote-role="user" aria-label={roleLabel}>
        {selectionControl}
        <div className="message-user__stack">
          {letterKey ? <button type="button" className="message-user__participant" aria-expanded={!folded}
            onClick={() => setExpandedLetter(folded ? letterKey : undefined)}>
            {folded ? <ChevronRight aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
            <bdi dir="auto">{participant}</bdi>
            {folded && <span className="message-user__letter-preview">{userMeasureText.trimStart().split("\n", 1)[0]?.trimEnd()}</span>}
          </button> : participant && (openSender
            ? <button type="button" className="message-user__participant" onClick={openSender}><bdi dir="auto">{participant}</bdi></button>
            : <bdi className="message-user__participant" dir="auto">{participant}</bdi>)}
          {item.automationOrigin !== undefined && <AutomationOriginBadge automationOrigin={item.automationOrigin} t={t} />}
          {attachments}
          {item.userInputAccepted && item.todoQuote && <div className="partner-reply-quote"><strong>{locale === 'zh-CN' ? '待办' : 'Affair'}</strong><span>{item.todoQuote.title}</span></div>}
          {quoted && <button type="button" className="partner-reply-quote" onClick={() => partnerConversation?.locateReplyQuote?.(quoted)}>
            <strong>{quoted.role === 'assistant' ? partner?.displayName : locale === 'zh-CN' ? '你' : 'You'}</strong><span>{quoteText || (locale === 'zh-CN' ? '仅附件消息' : 'Attachment-only message')}</span>
          </button>}
          {!folded && quotedUserMessage.segments.length > 0 && (
            <ExtensionBodyDisplay t={t} disabled={searchOnly || selectionActive || !!item.taskMessageSource}
              presentation={{ message: { clientId: item.id, role: "user", content: text, isStreaming: false } }}>
            <div className="message-user__bubble message-user__bubble--quoted" data-selection-quote-body={quoteBody}>
              <CollapsibleUserMessageContent measureText={userMeasureText} automation={item.automationOrigin !== undefined} t={t}>
                {userMessageSegments}
              </CollapsibleUserMessageContent>
            </div>
            </ExtensionBodyDisplay>
          )}
          {!folded && <SentMessageReferenceChips mentions={inputRanges === undefined ? [] : inputMentions.filter((_mention, index) => !renderedMentions.has(index))} actions={referenceActions} />}
          {letterKey && !folded && openSender && <Button tone="ghost" onClick={openSender}>{t("interaction.openTask")}</Button>}
          {!searchOnly && !selectionActive && showActions && <MessageActions ownerKey={personalization.ownerKey} sessionId={sessionId} sessionName={sessionName} item={item} text={actionText} align="right" locale={locale} t={t} onAddMessageToComposer={onAddMessageToComposer} onFork={onForkMessage} forking={forking} onStartShareSelection={onStartShareSelection} editable={editable} stopRunningToEdit={stopRunningToEdit} onEdit={onEdit} onPreviewMessageRewind={onPreviewMessageRewind} canPreviewMessageRewind={canPreviewMessageRewind} rewindToStartSupported={rewindToStartSupported} onDeleteMessage={onDeleteMessage} messageDeleteBlockedReason={messageDeleteBlockedReason} />}
        </div>
      </article>
      </RenderedShareSelectionContext.Provider>
    );
  }
  const assistantContent = <ExtensionReplyActions t={t} sessionId={sessionId} clientId={item.messageId ?? item.id}
    eventId={searchOnly || selectionActive || item.streaming || item.taskMessageSource || item.assistantPresentationCard
      || item.partnerPrivateOrigin || item.partnerPackageOpening ? undefined : item.sourceEventId} source={text} displayed={displayText}>
    {item.modelSubstitution && <p className="muted" role="note">{t("timeline.modelSubstitution", {
      selected: item.modelSubstitution.selectedModelId, actual: item.modelSubstitution.actualModelId
    })}</p>}
    {item.assistantPresentationCard !== undefined && !searchOnly
      ? <ExtensionCard card={item.assistantPresentationCard} t={t} readOnly />
      : <ExtensionBodyDisplay t={t} disabled={searchOnly || selectionActive || !!item.taskMessageSource || !!item.partnerPrivateOrigin || item.streaming}
          presentation={{ message: { clientId: item.id, role: "assistant", content: displayText, isStreaming: false } }}>
        <div className="markdown message-assistant__body" data-selection-quote-body={quoteBody}
          data-extension-selection={item.taskMessageSource || selectionActive ? undefined : quoteBody}><StreamingMarkdown text={displayText} streaming={item.streaming === true} streamFadeKey={`${sessionId}:${item.id}`} t={t} />{item.streaming && <span className={cx("streaming-cursor", reducedMotion && "streaming-cursor--reduced-motion")} aria-label={t("timeline.streaming")} />}</div>
        </ExtensionBodyDisplay>}
    {item.samplingInterrupted && <p className="message-assistant__sampling-interrupted muted" role="note">{t("timeline.samplingInterrupted")}</p>}
    {attachments}
    {partnerConversation?.confirmed && partner !== undefined && !item.streaming && displayText.trim()
      && item.partnerPrivateOrigin === undefined && <PartnerLearningFooter feedback={item.learning} locale={locale}
        disabled={!partnerConversation.editable || selectionActive}
        onOpen={destination => partnerConversation.openLearningSettings(destination)} />}
    {!searchOnly && !selectionActive && !item.streaming && showActions && <ExtensionHostUiSlot position="turn.footer" t={t}
      target={{ role, plugin: item.assistantPresentationCard?.extensionId }} />}
    {!searchOnly && !selectionActive && !item.streaming && (showActions || partner !== undefined) && <MessageActions ownerKey={personalization.ownerKey} sessionId={sessionId} sessionName={sessionName} item={item} text={richAnswerText(displayText)} align="left" locale={locale} t={t} onAddMessageToComposer={onAddMessageToComposer === undefined ? undefined : () => onAddMessageToComposer({ ...item, text: richAnswerText(displayText) })} onFork={onForkMessage} forking={forking} onStartShareSelection={onStartShareSelection} editable={false} onPreviewMessageRewind={onPreviewMessageRewind} canPreviewMessageRewind={canPreviewMessageRewind} rewindToStartSupported={rewindToStartSupported} onDeleteMessage={onDeleteMessage} messageDeleteBlockedReason={messageDeleteBlockedReason} />}
  </ExtensionReplyActions>;
  return (
    <RenderedShareSelectionContext.Provider value={shareSelected}>
    <article className={cx("message-assistant", partner !== undefined && "message-assistant--partner", selectionActive && "is-share-selecting")} data-message-client-id={item.id} data-message-run-id={item.runId} {...(shareable ? { [RENDERED_SHARE_MESSAGE_ATTRIBUTE]: item.id } : {})} data-selection-quote-message-id={item.id} data-selection-quote-source-event-id={item.sourceEventId} data-selection-quote-role="assistant" aria-label={roleLabel}>
      {partner !== undefined && <div className="partner-message-avatar" aria-hidden="true"><PartnerAvatar closeUp preset={partner.avatar} partner={partner} /></div>}
      {selectionControl}
      {partner !== undefined ? <div className="partner-message-content">{item.partnerPrivateOrigin !== undefined && <span className="partner-private-reply">{t("partners.privateReply")}</span>}{assistantContent}</div>
        : selectionActive ? <div className="message-assistant__selection-stack">{assistantContent}</div> : assistantContent}
    </article>
    </RenderedShareSelectionContext.Provider>
  );
}

function MessageSelectionControl({ item, selected, roleLabel, t, onToggle }: { readonly item: TimelineItemView; readonly selected: boolean; readonly roleLabel: string; readonly t: Translator; readonly onToggle: (itemId: string, extendRange: boolean) => void }): JSX.Element {
  return <button type="button" {...{ [RENDERED_SHARE_EXCLUDE_ATTRIBUTE]: "" }} className={cx("message-share-choice", selected && "is-selected")} role="checkbox" aria-checked={selected} aria-label={t("timeline.shareSelectionToggle", { role: roleLabel })} onClick={(event) => onToggle(item.id, event.shiftKey)}><span aria-hidden="true">{selected && <Check />}</span></button>;
}

export function MessageActions({ ownerKey, sessionId, sessionName, item, text, align, locale, t, onAddMessageToComposer, onFork, forking, onStartShareSelection, editable, stopRunningToEdit, onEdit, onPreviewMessageRewind, canPreviewMessageRewind, rewindToStartSupported, onDeleteMessage, messageDeleteBlockedReason }: { readonly ownerKey: string; readonly sessionId: string; readonly sessionName: string; readonly item: TimelineItemView; readonly text: string; readonly align: "left" | "right"; readonly locale: string; readonly t: Translator; readonly onAddMessageToComposer?: (item: TimelineItemView) => void; readonly onFork?: (item: TimelineItemView) => void; readonly forking: boolean; readonly onStartShareSelection?: (item: TimelineItemView) => void; readonly editable: boolean; readonly stopRunningToEdit?: boolean; readonly onEdit?: (item: TimelineItemView) => void; readonly onPreviewMessageRewind?: (item: TimelineItemView) => void; readonly canPreviewMessageRewind?: (item: TimelineItemView) => boolean; readonly rewindToStartSupported?: boolean; readonly onDeleteMessage?: (item: TimelineItemView) => void; readonly messageDeleteBlockedReason?: string }): JSX.Element {
  const sourceServerId = useConversationServerId(sessionId);
  const actionsRef = useRef<HTMLDivElement>(null);
  const ownerRef = useRef<{ readonly key: string; readonly document: Document; readonly release: () => void } | undefined>(undefined);
  const shareRequestRef = useRef<AbortController | undefined>(undefined);
  const copyRequestRef = useRef<object | undefined>(undefined);
  const feedbackIntentRef = useRef<object | undefined>(undefined);
  const translatorRef = useRef(t);
  translatorRef.current = t;
  const partnerConversation = usePartnerConversation();
  const partnerPresentation = partnerConversation?.kind === "partner";
  const forkable = !partnerPresentation && onFork !== undefined;
  const [sharing, setSharing] = useState(false);
  const [copying, setCopying] = useState<"text" | "link">();
  const [shareFeedback, setShareFeedback] = useState<{ readonly kind: "success" | "error"; readonly text: string; readonly copy?: "text" | "link" }>();
  const shareFeedbackTimerRef = useRef<{ readonly window: Window; readonly id: number } | undefined>(undefined);
  const clearFeedbackTimer = (): void => {
    const timer = shareFeedbackTimerRef.current;
    if (timer !== undefined) timer.window.clearTimeout(timer.id);
    shareFeedbackTimerRef.current = undefined;
  };
  const shareContent = {
    sessionName,
    messages: [{
      id: item.id,
      text,
      attachmentNames: item.attachments?.map((attachment) => attachment.fileName || attachment.title) ?? []
    }]
  };
  const actionOwnerKey = JSON.stringify([ownerKey, sessionId, item.id, item.sourceEventId, item.createdAt, shareContent]);
  const retireActions = (): void => {
    shareRequestRef.current?.abort();
    shareRequestRef.current = undefined;
    copyRequestRef.current = undefined;
    feedbackIntentRef.current = undefined;
    clearFeedbackTimer();
    setCopying(undefined);
    setSharing(false);
    setShareFeedback(undefined);
  };
  useLayoutEffect(() => {
    const document = actionsRef.current?.ownerDocument;
    if (document === undefined) return;
    const previous = ownerRef.current;
    if (previous?.key === actionOwnerKey && previous.document === document) return;
    previous?.release();
    retireActions();
    const ownerWindow = document.defaultView;
    const onPageHide = (): void => { if (ownerRef.current === owner) retireActions(); };
    const owner = { key: actionOwnerKey, document, release: () => ownerWindow?.removeEventListener("pagehide", onPageHide) };
    ownerRef.current = owner;
    ownerWindow?.addEventListener("pagehide", onPageHide);
  });
  useLayoutEffect(() => () => {
    ownerRef.current?.release();
    ownerRef.current = undefined;
    retireActions();
  }, []);
  const reportShareFeedback = (intent: object, kind: "success" | "error", value: string, copy?: "text" | "link"): void => {
    if (feedbackIntentRef.current !== intent) return;
    clearFeedbackTimer();
    setShareFeedback({ kind, text: value, ...(copy === undefined ? {} : { copy }) });
    const ownerWindow = actionsRef.current?.ownerDocument.defaultView;
    if (ownerWindow !== undefined && ownerWindow !== null) shareFeedbackTimerRef.current = {
      window: ownerWindow,
      id: ownerWindow.setTimeout(() => { shareFeedbackTimerRef.current = undefined; setShareFeedback(undefined); }, kind === "error" ? 5_000 : 2_400)
    };
  };
  const copyMessage = async (kind: "text" | "link", trigger: HTMLElement): Promise<void> => {
    const owner = ownerRef.current;
    if (owner === undefined || copyRequestRef.current !== undefined) return;
    const request = {};
    copyRequestRef.current = request;
    feedbackIntentRef.current = request;
    setCopying(kind);
    clearFeedbackTimer();
    setShareFeedback(undefined);
    const current = (): boolean => ownerRef.current === owner && copyRequestRef.current === request && actionsRef.current?.isConnected === true;
    try {
      const ownerWindow = trigger.ownerDocument.defaultView;
      const fileNames = kind === "text" && item.kind === "user" && !partnerPresentation
        ? item.attachments?.filter((attachment) => attachment.kind === "file" && attachment.fileName.trim().length > 0)
          .map((attachment) => attachment.fileName) ?? []
        : [];
      const desktop = ownerWindow?.jokoDesktop;
      if (kind === "link" && (!ownerWindow || desktop && (!sourceServerId || !desktop.capabilities.includes("navigation.deepLinks")))) {
        throw new Error("The original task link is unavailable.");
      }
      const value = kind === "link"
        ? sessionMessageDeepLink(sessionId, item.id, item.sourceEventId, ownerWindow!.location.href, desktop ? sourceServerId : undefined)
        : fileNames.length > 0
        ? [text, translatorRef.current("timeline.copyAttachmentNames", { names: fileNames.join(", ") })]
          .filter((part) => part.trim().length > 0).join("\n\n")
        : text;
      const clipboard = ownerWindow?.navigator.clipboard;
      if (clipboard?.writeText !== undefined) await clipboard.writeText(value);
      else if (partnerPresentation || !copyTextOnInsecureHttp(value, trigger)) throw new Error("Clipboard unavailable.");
      if (current()) reportShareFeedback(request, "success", translatorRef.current(kind === "text" ? "timeline.blockCopied" : "timeline.linkCopied"), kind);
    } catch {
      if (current()) reportShareFeedback(request, "error", translatorRef.current(kind === "text" ? "timeline.blockCopyFailed" : "timeline.linkCopyFailed"));
    } finally {
      if (current()) { copyRequestRef.current = undefined; setCopying(undefined); }
    }
  };
  const shareable = text.trim().length > 0 || (item.attachments?.length ?? 0) > 0;
  const shareMessage = async (trigger: HTMLElement): Promise<void> => {
    if (!shareable || shareRequestRef.current !== undefined) return;
    const owner = ownerRef.current;
    if (owner === undefined || owner.document !== trigger.ownerDocument) return;
    const intent = {};
    feedbackIntentRef.current = intent;
    clearFeedbackTimer();
    setShareFeedback(undefined);
    const sourceMessage = actionsRef.current?.closest<HTMLElement>(`[${RENDERED_SHARE_MESSAGE_ATTRIBUTE}]`);
    const timelineRoot = sourceMessage?.closest<HTMLElement>("[data-timeline-session-id]");
    if (
      sourceMessage === null || sourceMessage === undefined || sourceMessage.getAttribute(RENDERED_SHARE_MESSAGE_ATTRIBUTE) !== item.id
      || timelineRoot === null || timelineRoot === undefined || !timelineRoot.isConnected || timelineRoot.ownerDocument !== trigger.ownerDocument
      || timelineRoot.dataset.timelineSessionId !== sessionId
    ) {
      reportShareFeedback(intent, "error", t("timeline.shareNotReady"));
      return;
    }
    const orderedTimelineMessageIds = queryRenderedShareMessageIds(timelineRoot);
    const request = new AbortController();
    const action: BrowserActionContext = { ownerDocument: trigger.ownerDocument, signal: request.signal };
    shareRequestRef.current = request;
    const current = (): boolean => ownerRef.current === owner && shareRequestRef.current === request && !request.signal.aborted
      && actionsRef.current?.isConnected === true && actionsRef.current.ownerDocument === action.ownerDocument
      && sourceMessage.isConnected && sourceMessage.getAttribute(RENDERED_SHARE_MESSAGE_ATTRIBUTE) === item.id
      && sourceMessage.closest<HTMLElement>("[data-timeline-session-id]") === timelineRoot
      && timelineRoot.isConnected && timelineRoot.ownerDocument === action.ownerDocument
      && timelineRoot.dataset.timelineSessionId === sessionId
      && action.ownerDocument.defaultView?.document === action.ownerDocument && !action.ownerDocument.defaultView.closed;
    setSharing(true);
    try {
      assertBrowserActionCurrent(action);
      const blob = await buildRenderedShareMessageImagePng({ timelineRoot, sessionId, orderedTimelineMessageIds, content: shareContent, action });
      if (!current()) return;
      assertBrowserActionCurrent(action);
      const delivery = await deliverShareMessageImage(blob, shareMessageImageFilename(sessionName, item.createdAt), sessionName, action);
      if (!current()) return;
      if (delivery === "shared") reportShareFeedback(intent, "success", t("timeline.shareShared"));
      if (delivery === "dispatched") reportShareFeedback(intent, "success", t("timeline.shareDownloaded"));
    } catch (error) {
      if (!current()) return;
      reportShareFeedback(intent, "error", error instanceof ShareMessageImageTooLargeError
        ? t("timeline.shareTooLarge")
        : error instanceof ShareRenderedMessageNotMountedError || error instanceof ShareRenderedMessageImageUnavailableError
          ? t("timeline.shareNotReady")
        : error instanceof ShareMessageImageEmptyError
          ? t("timeline.shareEmpty")
          : t("timeline.shareFailed"));
    } finally {
      if (shareRequestRef.current === request) { shareRequestRef.current = undefined; setSharing(false); }
    }
  };
  const time = <time key="time" dateTime={new Date(item.createdAt).toISOString()}>{formatDateTime(item.createdAt, locale)}</time>;
  const usage = align === "left" && !partnerPresentation ? <MessageUsageMeta key="usage" usage={item.turnUsage} t={t} /> : null;
  const copied = shareFeedback?.kind === "success" && shareFeedback.copy === "text";
  const copy = <IconButton key="copy" className="copy-button" disabled={copying !== undefined} aria-busy={copying === "text"} label={copied ? t("timeline.blockCopied") : t("timeline.copy")} onClick={(event) => { void copyMessage("text", event.currentTarget); }}>{copying === "text" ? <Spinner label={t("common.loading")} /> : copied ? <Check aria-hidden="true" /> : <Clipboard aria-hidden="true" />}</IconButton>;
  const share = shareable
    ? <IconButton key="share" className="copy-button" disabled={sharing} disabledReason={sharing ? t("timeline.shareGenerating") : undefined} label={sharing ? t("timeline.shareGenerating") : t("timeline.shareAsImage")} onClick={(event) => { void shareMessage(event.currentTarget); }}>{sharing ? <Spinner label={t("timeline.shareGenerating")} /> : <Share aria-hidden="true" />}</IconButton>
    : null;
  const fork = forkable
    ? <IconButton key="fork" className="copy-button" disabled={forking} disabledReason={forking ? t("timeline.forkFromHere") : undefined} label={t("timeline.forkFromHere")} onClick={() => onFork?.(item)}>{forking ? <Spinner label={t("timeline.forkFromHere")} /> : <GitFork aria-hidden="true" />}</IconButton>
    : null;
  const edit = editable && onEdit !== undefined
    ? <IconButton key="edit" className="copy-button" label={t(stopRunningToEdit ? "timeline.stopAndEditMessage" : "timeline.editMessage")} onClick={() => onEdit(item)}><Pencil aria-hidden="true" /></IconButton>
    : null;
  const reply = partnerPresentation && (partnerConversation?.quoteReply || onAddMessageToComposer) ? <IconButton key="reply" className="copy-button" label={t("timeline.reply")}
    onClick={() => partnerConversation?.quoteReply ? partnerConversation.quoteReply(item) : onAddMessageToComposer?.(item)}><MessageSquarePlus aria-hidden="true" /></IconButton> : null;
  const topic = partnerConversation?.openTopic && item.sourceEventId && !item.streaming ? <IconButton key="topic" className="copy-button"
    label={locale === 'zh-CN' ? '在独立话题中讨论' : 'Discuss in a separate topic'} disabled={partnerConversation.openingTopicId !== undefined}
    onClick={() => partnerConversation.openTopic?.(item)}><MessageSquarePlus aria-hidden="true" /></IconButton> : null;
  const more = <MessageMoreMenu key="more" item={item} copying={copying !== undefined} onCopyLink={(trigger) => { void copyMessage("link", trigger); }} align={align} t={t} onAddMessageToComposer={partnerPresentation ? undefined : onAddMessageToComposer} onStartShareSelection={onStartShareSelection} onPreviewMessageRewind={onPreviewMessageRewind} canPreviewMessageRewind={canPreviewMessageRewind} rewindToStartSupported={rewindToStartSupported} onDeleteMessage={onDeleteMessage} messageDeleteBlockedReason={messageDeleteBlockedReason} />;
  return <div ref={actionsRef} {...{ [RENDERED_SHARE_EXCLUDE_ATTRIBUTE]: "" }} className={cx("message-actions", `message-actions--${align}`, partnerPresentation && "message-actions--partner", shareFeedback !== undefined && "has-feedback")}>{align === "left" ? <>{reply}{topic}<DesktopMessageReadAloudAction item={item} text={text} locale={locale} />{copy}{share}{fork}{more}{time}{usage}</> : <>{time}{reply}{topic}{copy}{share}{edit}{fork}{more}</>}
    <ExtensionHostUiSlot position="message.actions" t={t} target={{ role: item.kind, plugin: item.assistantPresentationCard?.extensionId }} />
    {shareFeedback !== undefined && <span className={cx("message-share-feedback", shareFeedback.kind === "error" && "is-error")} role={shareFeedback.kind === "error" ? "alert" : "status"}>{shareFeedback.text}</span>}</div>;
}

function MessageMoreMenu({ item, copying, onCopyLink, align, t, onAddMessageToComposer, onStartShareSelection, onPreviewMessageRewind, canPreviewMessageRewind, rewindToStartSupported, onDeleteMessage, messageDeleteBlockedReason }: { readonly item: TimelineItemView; readonly copying: boolean; readonly onCopyLink: (trigger: HTMLElement) => void; readonly align: "left" | "right"; readonly t: Translator; readonly onAddMessageToComposer?: (item: TimelineItemView) => void; readonly onStartShareSelection?: (item: TimelineItemView) => void; readonly onPreviewMessageRewind?: (item: TimelineItemView) => void; readonly canPreviewMessageRewind?: (item: TimelineItemView) => boolean; readonly rewindToStartSupported?: boolean; readonly onDeleteMessage?: (item: TimelineItemView) => void; readonly messageDeleteBlockedReason?: string }): JSX.Element {
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const rewindable = onPreviewMessageRewind !== undefined && (canPreviewMessageRewind?.(item) ?? messageDialogueRewindTarget(item, rewindToStartSupported) !== undefined);
  const deletable = onDeleteMessage !== undefined && resolveMessageDeleteTarget(item) !== undefined;
  const close = (): void => { detailsRef.current?.removeAttribute("open"); };
  return (
    <details
      ref={detailsRef}
      className="message-action-menu"
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) close(); }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        close();
        detailsRef.current?.querySelector<HTMLElement>("summary")?.focus();
      }}
    >
      <TipSummary label={t("timeline.moreActions")}><Ellipsis aria-hidden="true" /></TipSummary>
      <div className={cx("message-action-menu__popover", align === "right" && "message-action-menu__popover--right")} role="menu">
        {onAddMessageToComposer !== undefined && <button type="button" role="menuitem" onClick={() => { onAddMessageToComposer(item); close(); }}><MessageSquarePlus aria-hidden="true" />{t("timeline.addToChat")}</button>}
        {onStartShareSelection !== undefined && <button type="button" role="menuitem" onClick={() => { onStartShareSelection(item); close(); }}><Images aria-hidden="true" />{t("timeline.shareSelectionEntry")}</button>}
        <button type="button" role="menuitem" disabled={copying} onClick={(event) => { onCopyLink(event.currentTarget); close(); detailsRef.current?.querySelector<HTMLElement>("summary")?.focus(); }}><Link2 aria-hidden="true" />{t("timeline.copyLink")}</button>
        {rewindable && <button type="button" role="menuitem" onClick={() => { onPreviewMessageRewind(item); close(); }}><RotateCcw aria-hidden="true" />{t("timeline.rewindMessage")}</button>}
        <ExtensionHostUiSlot position="message.menu" t={t} target={{ role: item.kind, plugin: item.assistantPresentationCard?.extensionId }} onInvoke={close} />
        {deletable && <><span className="message-action-menu__separator" role="separator" />{messageDeleteBlockedReason === undefined
          ? <button type="button" role="menuitem" className="danger-text" aria-label={t("timeline.deleteMessage")} onClick={() => { onDeleteMessage?.(item); close(); }}><Trash2 aria-hidden="true" />{t("timeline.deleteMessage")}</button>
          : <Tip text={messageDeleteBlockedReason} focusable><button type="button" role="menuitem" className="danger-text" disabled aria-label={messageDeleteBlockedReason}><Trash2 aria-hidden="true" />{t("timeline.deleteMessage")}</button></Tip>}</>}
      </div>
    </details>
  );
}

export function MessageAttachment({ artifact, galleryId, t, onArtifactUrl, onArtifactDownload }: { readonly artifact: NonNullable<TimelineItemView["attachments"]>[number]; readonly galleryId?: string; readonly t: Translator; readonly onArtifactUrl: (blobId: string) => Promise<string>; readonly onArtifactDownload: OperationApi["downloadArtifact"] }): JSX.Element {
  const renderForShare = useRenderedShareSelection();
  const gallery = useContext(TimelineImageGalleryContext);
  const fileActions = useContext(NativeFileActionsContext);
  const { ownerKey } = useContext(TimelinePersonalizationContext);
  const [textPreviewTrigger, setTextPreviewTrigger] = useState<HTMLElement>();
  const mediaKind = timelineArtifactMediaKind(artifact.mediaType);
  const modelKind = timelineArtifactModelKind(artifact);
  const [image, markImageFailed] = useArtifactImageUrl(artifact.blobId, modelKind === undefined && mediaKind === undefined && artifact.kind === "image", onArtifactUrl);
  const textPreviewSupported = timelineArtifactSupportsTextPreview(artifact);
  const imagePreview = modelKind !== undefined
    ? <TimelineArtifactModel artifact={artifact} ownerKey={ownerKey} loadUrl={onArtifactUrl} onDownload={onArtifactDownload} t={t} className="message-attachment__preview message-attachment__preview--text" />
    : mediaKind !== undefined
    ? <TimelineArtifactMedia artifact={artifact} playbackOwnerKey={ownerKey} loadUrl={onArtifactUrl} t={t} className="message-attachment__media" />
    : artifact.kind !== "image"
    ? textPreviewSupported
      ? <IconButton className="message-attachment__preview message-attachment__preview--text" label={`${t("workspace.preview")}: ${artifact.fileName}`} tip={t("workspace.preview")} onClick={(event) => setTextPreviewTrigger(event.currentTarget)}><FileText aria-hidden="true" /></IconButton>
      : <span className="message-attachment__icon" aria-hidden="true"><FileOutput /></span>
    : image.status === "ready" && gallery !== undefined && galleryId !== undefined
      ? <button className="message-attachment__preview" type="button" data-gallery-image-id={galleryId} aria-label={t("timeline.openImage", { name: artifact.title })} onClick={(event) => gallery.open(galleryId, event.currentTarget)}><img src={image.url} alt={artifact.title} loading={renderForShare ? "eager" : "lazy"} onError={markImageFailed} /></button>
      : <span {...(artifact.kind === "image" && image.status === "loading" ? { [RENDERED_SHARE_CONTENT_PENDING_ATTRIBUTE]: "" } : {})} className={cx("message-attachment__icon", image.status === "error" && "image-preview--failed")} aria-hidden="true">{image.status === "error" ? <ImageOff /> : <ImageIcon />}</span>;
  return <>
    <article className={cx("message-attachment", mediaKind !== undefined && "message-attachment--media")}>{imagePreview}<span className="message-attachment__copy"><strong>{artifact.title}</strong><small>{artifact.fileName} · {formatBytes(artifact.byteSize)}</small>{mediaKind === undefined && image.status === "error" && <small className="image-preview__failure-label">{t("timeline.imageUnavailable")}</small>}</span><NativeArtifactFileActionsMenu actions={fileActions} artifact={artifact} ownerKey={JSON.stringify([ownerKey, artifact.id, artifact.blobId, "attachment-native-file"])} t={t} /><ArtifactDownloadButton iconOnly ownerKey={JSON.stringify([ownerKey, artifact.blobId, artifact.fileName])} connectionOwner={onArtifactUrl} label={t("timeline.downloadArtifact", { name: artifact.fileName })} errorLabel={t("workspace.downloadUnavailable")} action={(context) => onArtifactDownload(artifact.blobId, artifact.fileName, context)} /></article>
    {textPreviewTrigger !== undefined && <TimelineTextAttachmentLightbox
      ownerKey={JSON.stringify([ownerKey, artifact.id])}
      artifact={artifact}
      labels={{
        preview: t("workspace.preview"),
        loading: t("workspace.loadingPreview"),
        unavailable: t("workspace.filePreviewUnavailable"),
        tooLarge: t("workspace.previewTruncated"),
        copy: t("timeline.copy"),
        copied: t("timeline.blockCopied"),
        copyFailed: t("timeline.blockCopyFailed"),
        download: t("workspace.downloadFile"),
        close: t("common.close")
      }}
      returnFocus={textPreviewTrigger}
      toolbarActions={close => <NativeArtifactFileActionsMenu actions={fileActions} artifact={artifact} ownerKey={JSON.stringify([ownerKey, artifact.id, artifact.blobId, "text-preview-native-file"])} onOpened={close} t={t} />}
      loadUrl={onArtifactUrl}
      onDownload={onArtifactDownload}
      onClose={() => setTextPreviewTrigger(undefined)}
    />}
  </>;
}

function TimelineArtifactReferencePreview({ artifact, trigger, ownerKey, t, onArtifactUrl, onArtifactDownload, onClose }: {
  readonly artifact: ArtifactView;
  readonly trigger: HTMLElement;
  readonly ownerKey: string;
  readonly t: Translator;
  readonly onArtifactUrl: (blobId: string) => Promise<string>;
  readonly onArtifactDownload: OperationApi["downloadArtifact"];
  readonly onClose: () => void;
}): JSX.Element {
  const fileActions = useContext(NativeFileActionsContext);
  if (timelineArtifactSupportsTextPreview(artifact)) return <TimelineTextAttachmentLightbox
    ownerKey={JSON.stringify([ownerKey, artifact.id])} artifact={artifact} returnFocus={trigger}
    toolbarActions={close => <NativeArtifactFileActionsMenu actions={fileActions} artifact={artifact} ownerKey={JSON.stringify([ownerKey, artifact.id, artifact.blobId, "reference-text-native-file"])} onOpened={close} t={t} />}
    loadUrl={onArtifactUrl} onDownload={onArtifactDownload} onClose={onClose}
    labels={{ preview: t("workspace.preview"), loading: t("workspace.loadingPreview"), unavailable: t("workspace.filePreviewUnavailable"),
      tooLarge: t("workspace.previewTruncated"), copy: t("timeline.copy"), copied: t("timeline.blockCopied"),
      copyFailed: t("timeline.blockCopyFailed"), download: t("workspace.downloadFile"), close: t("common.close") }}
  />;
  if (artifact.kind === "image") return <TimelineImageLightbox
    images={[{
      id: artifact.id,
      artifactId: artifact.id,
      blobId: artifact.blobId,
      ...(artifact.sourceSessionId === undefined ? {} : { sourceSessionId: artifact.sourceSessionId }),
      sourceRevealAvailable: artifact.sourceRevealAvailable,
      title: artifact.title,
      fileName: artifact.fileName,
      byteSize: artifact.byteSize
    }]}
    startImageId={artifact.id} returnFocus={trigger} t={t} loadUrl={onArtifactUrl} onDownload={onArtifactDownload} onClose={onClose}
  />;
  return <Modal open title={artifact.title || artifact.fileName} description={artifact.description} showClose closeLabel={t("common.close")}
    ownerDocument={trigger.ownerDocument} restoreFocusFallback={() => trigger} onClose={onClose}>
    <MessageAttachment artifact={artifact} t={t} onArtifactUrl={onArtifactUrl} onArtifactDownload={onArtifactDownload} />
  </Modal>;
}

type ArtifactImageLoadState =
  | { readonly status: "loading"; readonly sourceKey: string }
  | { readonly status: "ready"; readonly sourceKey: string; readonly url: string }
  | { readonly status: "error"; readonly sourceKey: string };

function useArtifactImageUrl(blobId: string, enabled: boolean, onArtifactUrl: (blobId: string) => Promise<string>, explicitOwnerKey?: string): readonly [ArtifactImageLoadState, () => void] {
  const { ownerKey } = useContext(TimelinePersonalizationContext);
  const sourceKey = JSON.stringify([explicitOwnerKey ?? ownerKey, blobId]);
  const [recovery, setRecovery] = useState(0);
  const [state, setState] = useState<ArtifactImageLoadState>({ status: "loading", sourceKey });
  const onArtifactUrlRef = useRef(onArtifactUrl);
  onArtifactUrlRef.current = onArtifactUrl;
  useEffect(() => {
    let active = true;
    setState({ status: "loading", sourceKey });
    if (enabled) {
      void onArtifactUrlRef.current(blobId)
        .then((url) => { if (active) setState({ status: "ready", sourceKey, url }); })
        .catch(() => { if (active) setState({ status: "error", sourceKey }); });
    }
    return () => { active = false; };
  }, [blobId, enabled, sourceKey, recovery]);
  useEffect(() => {
    if (!enabled || state.sourceKey !== sourceKey || state.status !== "error") return;
    const retry = (): void => setRecovery(value => value + 1);
    window.addEventListener("online", retry);
    window.addEventListener("focus", retry);
    return () => { window.removeEventListener("online", retry); window.removeEventListener("focus", retry); };
  }, [enabled, sourceKey, state]);
  const markFailed = useCallback(() => setState({ status: "error", sourceKey }), [sourceKey]);
  return [state.sourceKey === sourceKey ? state : { status: "loading", sourceKey }, markFailed];
}

export function ThinkingBlock({ item, locale, t }: { readonly item: TimelineItemView; readonly locale: string; readonly t: Translator }): JSX.Element {
  const title = item.thinkingRedacted ? t("timeline.thinkingHidden")
    : item.thinkingDurationMs === undefined ? item.title ?? t("timeline.thinking")
    : t("timeline.thinkingDuration", { seconds: Math.floor(item.thinkingDurationMs / 1_000) });
  return (
    <details className="thinking-block" open={item.streaming || !item.collapsed}>
      <summary><Brain aria-hidden="true" /><strong>{title}</strong>{item.streaming && <span className="thinking-pulse" />}<time>{formatDateTime(item.createdAt, locale)}</time><ChevronDown className="details-chevron" aria-hidden="true" /></summary>
      <div className="thinking-block__content markdown"><StreamingMarkdown text={item.thinkingRedacted ? t("timeline.thinkingHidden") : item.text ?? ""} streaming={item.streaming === true} t={t} /></div>
    </details>
  );
}

export function StreamingMarkdown({ text, streaming, streamFadeKey, preserveGroupLines, t }: { readonly text: string; readonly streaming: boolean; readonly streamFadeKey?: string; readonly preserveGroupLines?: boolean; readonly t: Translator }): JSX.Element {
  const personalization = useContext(TimelinePersonalizationContext);
  const searchOnly = useContext(TimelineSearchOnly);
  const throttled = useStreamingMarkdownText(text, streaming);
  const source = streaming ? throttled : text;
  const fade = timelineStreamFadeActive(streaming, personalization.streamFadeEnabled, personalization.reducedMotion);
  const rendered = useMemo(() => fade ? repairStreamingMarkdown(source) : source, [source, fade]);
  const fadeState = useMemo(() => fade ? timelineWordFadeState(streamFadeKey) : undefined, [fade, streamFadeKey]);
  const candidate = useMemo(() => fadeState === undefined ? undefined : createTimelineWordFadeCandidate(fadeState), [fadeState, rendered]);
  useLayoutEffect(() => {
    if (fadeState !== undefined && candidate !== undefined) commitTimelineWordFadeCandidate(fadeState, candidate);
  }, [candidate, fadeState]);
  useEffect(() => {
    if (!fade) releaseTimelineWordFadeState(streamFadeKey);
  }, [fade, streamFadeKey]);
  const settleWord = useCallback((event: { readonly animationName: string; readonly currentTarget: { readonly dataset: DOMStringMap } }) => {
    if (fadeState !== undefined) markTimelineWordFadeSettled(fadeState, event);
  }, [fadeState]);
  const parts = useMemo(() => streamFadeKey === undefined ? [] : splitRichAnswer(source), [source, streamFadeKey]);
  if (parts.some(part => part.kind === "rich")) return <>{parts.map(part => part.kind === "rich"
    ? <RichAnswer key={part.key} source={part.source} complete={part.complete || !streaming}
      stateKey={JSON.stringify([personalization.answerStateOwnerKey ?? personalization.ownerKey, streamFadeKey, part.key])}
      locale={personalization.locale ?? "en"}
      onSend={searchOnly ? undefined : personalization.onSendRichAnswer}
      renderMedia={node => searchOnly ? null : <RichAnswerMedia node={node} actions={{ ownerKey: personalization.ownerKey, sessionId: personalization.sessionId, t,
        onLoadWorkspaceAsset: personalization.onLoadWorkspaceAsset, onOpenHttpLink: personalization.onOpenHttpLink }} />}
      renderMarkdown={(value, id) => <ParsedMarkdown key={id} text={value} t={t} onWordFadeSettled={settleWord} />} />
    : <ParsedMarkdown key={part.key} messagePart={streaming ? undefined : part.key} text={fade ? repairStreamingMarkdown(part.source) : part.source} t={t}
      wordFade={candidate} onWordFadeSettled={settleWord} />)}</>;
  return <ParsedMarkdown
    text={rendered}
    messagePart={streamFadeKey !== undefined && !streaming ? 0 : undefined}
    preserveGroupLines={preserveGroupLines}
    t={t}
    wordFade={candidate}
    onWordFadeSettled={settleWord}
  />;
}

const ParsedMarkdown = memo(function ParsedMarkdown({ text, t, wordFade, onWordFadeSettled, preserveGroupLines, messagePart }: {
  readonly messagePart?: number;
  readonly preserveGroupLines?: boolean;
  readonly text: string;
  readonly t: Translator;
  readonly wordFade?: ReturnType<typeof createTimelineWordFadeCandidate>;
  readonly onWordFadeSettled: (event: { readonly animationName: string; readonly currentTarget: { readonly dataset: DOMStringMap } }) => void;
}): JSX.Element {
  const personalization = useContext(TimelinePersonalizationContext);
  const referenceActions = useMemo<TimelineReferenceActions>(() => ({
    ownerKey: personalization.ownerKey,
    sessionId: personalization.sessionId,
    t,
    ...(personalization.onOpenHttpLink === undefined ? {} : { onOpenHttpLink: personalization.onOpenHttpLink }),
    ...(personalization.onOpenWorkspaceHtml === undefined ? {} : { onOpenWorkspaceHtml: personalization.onOpenWorkspaceHtml }),
    onDownloadWorkspaceDirectory: personalization.onDownloadWorkspaceDirectory,
    ...(personalization.onLoadWorkspaceAsset === undefined ? {} : { onLoadWorkspaceAsset: personalization.onLoadWorkspaceAsset }),
    ...(personalization.onWorkspaceImageToComposer === undefined ? {} : { onWorkspaceImageToComposer: personalization.onWorkspaceImageToComposer })
  }), [personalization.ownerKey, personalization.onLoadWorkspaceAsset, personalization.onOpenHttpLink, personalization.onOpenWorkspaceHtml, personalization.onDownloadWorkspaceDirectory, personalization.onWorkspaceImageToComposer, personalization.sessionId, t]);
  const renderActions = useMemo(() => ({ referenceActions, onWordFadeSettled }), [onWordFadeSettled, referenceActions]);
  const normalized = useMemo(() => normalizeTimelineMathDelimiters(text), [text]);
  const layout = useContext(ExtensionMessageLayout);
  const remarkPlugins = useMemo<NonNullable<ComponentProps<typeof ReactMarkdown>["remarkPlugins"]>>(
    () => preserveGroupLines ? GROUP_MESSAGE_REMARK_PLUGINS : !layout || messagePart === undefined
      ? TIMELINE_REMARK_PLUGINS : [...TIMELINE_REMARK_PLUGINS, [remarkExtensionMessages, messagePart, layout]],
    [layout, messagePart, preserveGroupLines]);
  const rehypePlugins = useMemo(() => wordFade === undefined
    ? TIMELINE_REHYPE_PLUGINS
    : [...TIMELINE_REHYPE_PLUGINS, [rehypeTimelineStreamFade, wordFade]] as NonNullable<ComponentProps<typeof ReactMarkdown>["rehypePlugins"]>, [wordFade]);
  return <TimelineMarkdownRenderContext.Provider value={renderActions}>
    <TimelineLinkSourceContext.Provider value={text}>
      <TimelineMarkdownDocument urlTransform={taskMarkdownUrl} remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins} components={SAFE_MARKDOWN_COMPONENTS} skipHtml>{normalized}</TimelineMarkdownDocument>
    </TimelineLinkSourceContext.Provider>
  </TimelineMarkdownRenderContext.Provider>;
});

function useStreamingMarkdownText(value: string, streaming: boolean, intervalMs = 100): string {
  const [throttled, setThrottled] = useState(value);
  const latestRef = useRef(value);
  const lastEmissionRef = useRef(0);
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    latestRef.current = value;
    if (!streaming) {
      if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
      setThrottled(value);
      return;
    }

    const now = performance.now();
    const delay = streamingMarkdownThrottleDelay(now, lastEmissionRef.current, intervalMs);
    if (delay === 0) {
      if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
      lastEmissionRef.current = now;
      setThrottled(value);
    } else if (timerRef.current === undefined) {
      timerRef.current = window.setTimeout(() => {
        timerRef.current = undefined;
        lastEmissionRef.current = performance.now();
        setThrottled(latestRef.current);
      }, delay);
    }
  }, [intervalMs, streaming, value]);

  useEffect(() => () => {
    if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
  }, []);

  return streamingMarkdownRenderValue(value, throttled, streaming);
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true);
  useEffect(() => {
    const query = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (query === undefined) return;
    const update = (event: MediaQueryListEvent): void => setReduced(event.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return reduced;
}

export function ToolBlock({ item, locale, t, onArtifactUrl, onArtifactDownload }: { readonly item: TimelineItemView; readonly locale: string; readonly t: Translator; readonly onArtifactUrl: (blobId: string) => Promise<string>; readonly onArtifactDownload: OperationApi["downloadArtifact"] }): JSX.Element {
  const { ownerKey } = useContext(TimelinePersonalizationContext);
  const partnerDelegationActions = useContext(TimelinePartnerDelegationContext);
  const searchOnly = useContext(TimelineSearchOnly);
  const partner = usePartnerConversation();
  const [payloadPreview, setPayloadPreview] = useState<{ readonly sectionId: ToolPayloadSection["id"]; readonly trigger: HTMLButtonElement }>();
  const tool = item.tool;
  if (tool === undefined) return <NoticeBlock item={item} icon={<Wrench />} title={item.title ?? t("timeline.tool")} locale={locale} />;
  if (item.partnerPrivateSent !== undefined && partner?.kind === "partner" && partner.partner?.canonicalSessionId === partner.sessionId) {
    const receipt = item.partnerPrivateSent;
    return <PartnerPrivateSentCard key={JSON.stringify([partner.ownerKey, receipt.messageId, receipt.threadId, receipt.recipientPartnerId])}
      receipt={receipt} read={partner.readSentPrivateMessage} openThread={partner.openPrivateThread} t={t} />;
  }
  const partnerDelegation = readPartnerDelegationCardData(tool);
  if (partnerDelegation !== undefined) return <PartnerDelegationInlineCard
    initial={partnerDelegation.delegation}
    targetName={partnerDelegation.targetName}
    ownerKey={`${ownerKey}:${item.id}`}
    actions={partnerDelegationActions}
    t={t}
  />;
  const open = tool.state === "running" || tool.state === "waiting" || tool.state === "failed";
  const fileChanges = parseToolFileChangeSet(tool.name, tool.input)?.changes;
  const presentation = fileChanges === undefined ? describeToolPresentation(tool.name, tool.input) : undefined;
  const fileChangeHeading = fileChanges === undefined
    ? undefined
    : fileChanges.length === 1
      ? toolFileChangePath(fileChanges[0]!)
      : t("timeline.fileChangeFiles", { count: fileChanges.length });
  const fileChangeDetail = fileChanges?.length === 1
    ? `${t(`timeline.fileChange.${fileChanges[0]!.action}`)} · ${toolStateLabel(tool.state, t)}`
    : undefined;
  const presentationHeading = presentation === undefined ? undefined : t(toolPresentationKey(presentation.action));
  const presentationDetail = presentation?.primary === undefined
    ? undefined
    : `${presentation.primary} · ${toolStateLabel(tool.state, t)}`;
  const payloadSections: readonly ToolPayloadSection[] = [
    ...(tool.input === "" ? [] : [{ id: "input" as const, label: t("common.input"), text: tool.input }]),
    ...(tool.output === undefined ? [] : [{ id: "output" as const, label: t("common.output"), text: tool.output }])
  ];
  return (
    <details className={cx("tool-block", `tool-block--${tool.state}`)} open={open}>
      <summary>
        <span className="tool-block__icon"><ToolIcon name={tool.name} /></span>
        <span className="tool-block__heading"><strong>{fileChangeHeading ?? presentationHeading ?? tool.name}</strong><small>{fileChangeDetail ?? presentationDetail ?? toolStateLabel(tool.state, t)}</small></span>
        <Pill tone={tool.isError || tool.state === "failed" ? "danger" : tool.state === "succeeded" ? "success" : "neutral"}>{tool.state}</Pill>
        <time>{formatDateTime(item.createdAt, locale)}</time>
        <ChevronDown className="details-chevron" aria-hidden="true" />
      </summary>
      <ExtensionBodyDisplay t={t} disabled={searchOnly || !!item.taskMessageSource || !["succeeded", "failed", "aborted"].includes(tool.state)}
        plugin={item.extensionCard?.extensionId}
        presentation={{ tool: { clientId: item.id, name: tool.name, input: tool.input, output: tool.output } }}>
      <div className="tool-block__detail">
        {tool.input !== "" && <section><div className="tool-block__payload-heading"><h4>{t("common.input")}</h4><ToolPayloadOpenButton label={`${t("timeline.toolPayloadOpen")} · ${t("common.input")}`} onClick={(trigger) => setPayloadPreview({ sectionId: "input", trigger })} /></div><WindowedText text={tool.input} label={`${tool.name} ${t("common.input")}`} /></section>}
        {tool.output !== undefined && <section><div className="tool-block__payload-heading"><h4>{t("common.output")}</h4><ToolPayloadOpenButton label={`${t("timeline.toolPayloadOpen")} · ${t("common.output")}`} onClick={(trigger) => setPayloadPreview({ sectionId: "output", trigger })} /></div><WindowedText text={tool.output} label={`${tool.name} ${t("common.output")}`} quoteToolOutputId={item.kind === "toolResult" ? item.id : undefined} /></section>}
        {(item.attachments?.length ?? 0) > 0 && <div className="message-attachments" aria-label={t("timeline.attachments")}>{item.attachments?.map((attachment, index) => <MessageAttachment artifact={attachment} galleryId={timelineMessageAttachmentGalleryId(item.id, attachment.id, index)} t={t} onArtifactUrl={onArtifactUrl} onArtifactDownload={onArtifactDownload} key={`${attachment.id}:${index}`} />)}</div>}
      </div>
      </ExtensionBodyDisplay>
      {payloadPreview !== undefined && <ToolPayloadLightbox ownerKey={JSON.stringify([ownerKey, item.id, item.sourceEventId])} title={tool.name} sections={payloadSections} initialSectionId={payloadPreview.sectionId} returnFocus={payloadPreview.trigger} labels={{ close: t("common.close"), copy: t("timeline.toolPayloadCopy"), copyTitle: t("timeline.toolPayloadCopyTitle"), copied: t("timeline.toolPayloadCopied"), copyFailed: t("timeline.toolPayloadCopyFailed"), selectAll: t("timeline.toolPayloadSelectAll"), allFiles: t("timeline.toolPayloadAllFiles"), chooseFile: t("timeline.toolPayloadChooseFile") }} onClose={() => setPayloadPreview(undefined)} />}
    </details>
  );
}

function toolPresentationKey(action: ToolPresentationAction): MessageKey {
  return `timeline.toolAction.${action}`;
}

function toolFileChangePath(change: ToolFileChangeView): string {
  return change.movePath === undefined ? change.path : `${change.path} → ${change.movePath}`;
}

export function ArtifactBlock({ item, icon, locale, t, onArtifactUrl, onArtifactDownload }: { readonly item: TimelineItemView; readonly icon: JSX.Element; readonly locale: string; readonly t: Translator; readonly onArtifactUrl: (blobId: string) => Promise<string>; readonly onArtifactDownload: OperationApi["downloadArtifact"] }): JSX.Element {
  const artifact = item.artifact;
  const gallery = useContext(TimelineImageGalleryContext);
  const fileActions = useContext(NativeFileActionsContext);
  const { ownerKey } = useContext(TimelinePersonalizationContext);
  const mediaKind = artifact === undefined ? undefined : timelineArtifactMediaKind(artifact.mediaType);
  const modelKind = artifact === undefined ? undefined : timelineArtifactModelKind(artifact);
  const [image, markImageFailed] = useArtifactImageUrl(artifact?.blobId ?? "", modelKind === undefined && mediaKind === undefined && item.kind === "image" && artifact !== undefined, onArtifactUrl);
  const galleryId = artifact === undefined ? undefined : timelineArtifactGalleryId(item.id, artifact.id);
  return (
    <article className="artifact-block">
      {modelKind === undefined && mediaKind !== undefined && artifact !== undefined && <TimelineArtifactMedia artifact={artifact} playbackOwnerKey={ownerKey} loadUrl={onArtifactUrl} t={t} className="artifact-block__media" />}
      {modelKind === undefined && mediaKind === undefined && item.kind === "image" && artifact !== undefined && (image.status === "ready" && gallery !== undefined && galleryId !== undefined
        ? <button className="artifact-block__image" type="button" data-gallery-image-id={galleryId} aria-label={t("timeline.openImage", { name: artifact.title })} onClick={(event) => gallery.open(galleryId, event.currentTarget)}><img src={image.url} alt={artifact.title ?? item.title ?? t("timeline.image")} loading="lazy" onError={markImageFailed} /></button>
        : <div className={cx("artifact-block__image-placeholder", image.status === "error" && "image-preview--failed")} role={image.status === "error" ? "status" : undefined}>{image.status === "error" ? <><ImageOff aria-hidden="true" /><span>{t("timeline.imageUnavailable")}</span></> : <Spinner label={t("common.loading")} />}</div>)}
      <div className="artifact-block__row">
        <span className="artifact-block__icon" aria-hidden="true">{icon}</span>
        <div><strong>{artifact?.title ?? item.title ?? t("timeline.artifact")}</strong><span>{artifact === undefined ? item.text : `${artifact.fileName} · ${formatBytes(artifact.byteSize)}`}</span></div>
        <time>{formatDateTime(item.createdAt, locale)}</time>
        {modelKind !== undefined && artifact !== undefined && <TimelineArtifactModel artifact={artifact} ownerKey={ownerKey} loadUrl={onArtifactUrl} onDownload={onArtifactDownload} t={t} />}
        {artifact !== undefined && <NativeArtifactFileActionsMenu actions={fileActions} artifact={artifact} ownerKey={JSON.stringify([ownerKey, artifact.id, artifact.blobId, "artifact-native-file"])} t={t} />}
        {artifact !== undefined && <ArtifactDownloadButton iconOnly ownerKey={JSON.stringify([ownerKey, artifact.blobId, artifact.fileName])} connectionOwner={onArtifactUrl} label={t("timeline.downloadArtifact", { name: artifact.fileName })} errorLabel={t("workspace.downloadUnavailable")} action={(context) => onArtifactDownload(artifact.blobId, artifact.fileName, context)} />}
      </div>
    </article>
  );
}

export function TimelineImageLightbox({ images, startImageId, returnFocus, t, loadUrl, onDownload, onSendToChat, onClose, ownerKey: explicitOwnerKey }: { readonly images: readonly TimelineGalleryImage[]; readonly startImageId: string; readonly returnFocus: HTMLElement; readonly t: Translator; readonly loadUrl: (blobId: string) => Promise<string>; readonly onDownload: OperationApi["downloadArtifact"]; readonly onSendToChat?: import("../file-attachment-insertion.js").ImageToChat; readonly onClose: () => void; readonly ownerKey?: string }): JSX.Element {
  const { ownerKey: timelineOwnerKey } = useContext(TimelinePersonalizationContext);
  const ownerKey = explicitOwnerKey ?? timelineOwnerKey;
  const fileActions = useContext(NativeFileActionsContext);
  const startIndex = Math.max(0, images.findIndex((image) => image.id === startImageId));
  const [index, setIndex] = useState(startIndex);
  const current = images[index] ?? images[0];
  const [image, markImageFailed] = useArtifactImageUrl(current?.blobId ?? "", current !== undefined, loadUrl, ownerKey);
  const showPrevious = (): void => setIndex((currentIndex) => moveTimelineGalleryIndex(currentIndex, images.length, -1));
  const showNext = (): void => setIndex((currentIndex) => moveTimelineGalleryIndex(currentIndex, images.length, 1));

  if (current === undefined) return <></>;
  return <WorkspaceImageLightbox
    ownerKey={JSON.stringify([ownerKey, current.id, current.blobId])}
    src={image.status === "ready" ? image.url : ""}
    status={image.status}
    name={current.fileName}
    labels={{
      close: t("common.close"),
      copy: t("workspace.imageCopy"),
      copied: t("workspace.imageCopied"),
      copyFailed: t("workspace.imageCopyFailed"),
      saveAs: t("workspace.imageSaveAs"),
      saveFailed: t("workspace.imageSaveFailed"),
      annotate: t("workspace.imageAnnotate"),
      discardAnnotation: t("workspace.imageDiscardAnnotation"),
      undoAnnotation: t("workspace.imageUndoAnnotation"),
      sendToChat: t("workspace.imageSendToChat"),
      sendFailed: t("workspace.imageSendFailed"),
      previousImage: t("timeline.previousImage"),
      nextImage: t("timeline.nextImage"),
      zoomIn: t("timeline.zoomIn"),
      zoomOut: t("timeline.zoomOut"),
      fitImage: t("timeline.fitImage"),
      actualSize: t("timeline.actualSize"),
      loading: t("common.loading"),
      unavailable: t("timeline.imageUnavailable")
    }}
    gallery={{ index, total: images.length, onPrevious: showPrevious, onNext: showNext }}
    showZoomControls
    returnFocus={returnFocus}
    toolbarActions={close => <NativeArtifactFileActionsMenu actions={fileActions} artifact={{
      id: current.artifactId,
      blobId: current.blobId,
      ...(current.sourceSessionId === undefined ? {} : { sourceSessionId: current.sourceSessionId }),
      sourceRevealAvailable: current.sourceRevealAvailable,
      fileName: current.fileName,
      byteSize: current.byteSize
    }} ownerKey={JSON.stringify([ownerKey, current.id, current.blobId, "native-file"])} onOpened={close} t={t} />}
    onClose={onClose}
    onDownload={(context) => onDownload(current.blobId, current.fileName, context)}
    onImageError={markImageFailed}
    {...(onSendToChat === undefined ? {} : { onSendToChat })}
  />;
}

function DiffBlock({ item, locale, t, onArtifactUrl, onArtifactDownload, onWorkspaceRewind, onOpenGeneratedFile, onOpenTurnReview }: { readonly item: TimelineItemView; readonly locale: string; readonly t: Translator; readonly onArtifactUrl: (blobId: string) => Promise<string>; readonly onArtifactDownload: OperationApi["downloadArtifact"]; readonly onWorkspaceRewind?: (workspaceId: string, changeSetId: string) => void; readonly onOpenGeneratedFile?: (workspaceId: string, relativePath: string) => void; readonly onOpenTurnReview?: (changeSetId: string, relativePath?: string) => void }): JSX.Element {
  const diff = item.workspaceDiff;
  const changeSetId = diff?.changeSetId;
  const canOpenExactReview = changeSetId !== undefined && onOpenTurnReview !== undefined;
  return (
    <>
    <GeneratedFilesCard t={t} workspaceId={diff?.workspaceId} onDownload={onArtifactDownload} connectionOwner={onArtifactUrl}
      {...(item.documentFiles === undefined ? {} : { documents: item.documentFiles })}
      {...(diff === undefined || diff.workspaceId.length === 0 || onOpenGeneratedFile === undefined ? {} : {
        files: diff.generatedFiles, onOpenFile: (relativePath: string) => onOpenGeneratedFile(diff.workspaceId, relativePath)
      })} />
    <details className="diff-block" open={diff?.files.some((file) => file.status === "conflicted") === true}>
      <summary><FileDiff aria-hidden="true" /><strong>{item.title ?? t("timeline.workspaceChanges")}</strong>{diff !== undefined && <Pill tone={diff.truncated ? "warning" : "neutral"}>{diff.files.length}</Pill>}<time>{formatDateTime(item.createdAt, locale)}</time><ChevronDown className="details-chevron" aria-hidden="true" /></summary>
      {diff === undefined ? <pre className="diff-content">{item.text ?? t("timeline.noTextDiff")}</pre> : <div className="timeline-workspace-diff">
        {canOpenExactReview && <div className="timeline-workspace-diff__actions"><Button tone="secondary" onClick={() => onOpenTurnReview(changeSetId)}><FileDiff aria-hidden="true" />{t("timeline.reviewChanges")}</Button></div>}
        {diff.files.map((file) => <section className="timeline-diff-file" key={`${file.oldPath ?? ""}:${file.path}`}><header>{canOpenExactReview ? <button className="timeline-diff-file__review" type="button" title={file.path} onClick={() => onOpenTurnReview(changeSetId, file.path)}><strong>{file.oldPath === undefined ? file.path : `${file.oldPath} → ${file.path}`}</strong></button> : <strong>{file.oldPath === undefined ? file.path : `${file.oldPath} → ${file.path}`}</strong>}{file.status !== undefined && <Pill tone={file.status === "conflicted" ? "danger" : "neutral"}>{file.status}</Pill>}{file.fullDiffBlobId !== undefined && <ArtifactDownloadButton iconOnly ownerKey={JSON.stringify([file.fullDiffBlobId, file.path])} connectionOwner={onArtifactDownload} label={t("timeline.downloadArtifact", { name: `${file.path}.diff` })} errorLabel={t("workspace.downloadUnavailable")} action={(context) => onArtifactDownload(file.fullDiffBlobId as string, `${file.path}.diff`, context)} />}</header>{file.binary ? <p className="muted">{t("timeline.binaryDiff")}</p> : file.hunks.length === 0 ? <pre>{file.text || t("timeline.noTextDiff")}</pre> : file.hunks.map((hunk, index) => <div className="timeline-diff-hunk" key={`${hunk.oldStart}:${hunk.newStart}:${index}`}><code className="timeline-diff-hunk__heading">@@ -{hunk.oldStart},{hunk.oldCount} +{hunk.newStart},{hunk.newCount} @@ {hunk.heading}</code><pre>{hunk.lines.map((line, lineIndex) => <span className={`diff-line diff-line--${line.kind}`} key={`${line.oldLine}:${line.newLine}:${lineIndex}`}><span>{line.oldLine || ""}</span><span>{line.newLine || ""}</span><code>{line.kind === "added" ? "+" : line.kind === "removed" ? "-" : line.kind === "noNewline" ? "\\" : " "}{line.text}</code></span>)}</pre></div>)}</section>)}
        {diff.truncated && <p className="inline-warning"><AlertCircle aria-hidden="true" />{t("timeline.diffTruncated")}{diff.completeDiffBlobId !== undefined && <ArtifactDownloadButton tone="ghost" ownerKey={diff.completeDiffBlobId} connectionOwner={onArtifactDownload} label={t("common.download")} errorLabel={t("workspace.downloadUnavailable")} action={(context) => onArtifactDownload(diff.completeDiffBlobId as string, "workspace.diff", context)} />}</p>}
        {diff.gaps.length > 0 && <ul className="timeline-diff-gaps">{diff.gaps.map((gap) => <li key={gap}>{gap}</li>)}</ul>}
        {diff.changeSetId !== undefined && diff.workspaceId.length > 0 && onWorkspaceRewind !== undefined && <Button onClick={() => onWorkspaceRewind(diff.workspaceId, diff.changeSetId as string)}><RotateCcw aria-hidden="true" />{t("timeline.previewRewind")}</Button>}
      </div>}
    </details>
    </>
  );
}

export function ErrorBlock({ item, locale, onRetry, onRecovery, recoveryContext, t }: { readonly item: TimelineItemView; readonly locale: string; readonly onRetry?: (error: ErrorView) => void; readonly onRecovery?: (error: ErrorView, action: ErrorRecoveryActionView) => void; readonly recoveryContext?: RecoveryActionContext; readonly t?: Translator }): JSX.Element {
  const error = item.error;
  const actions = error === undefined || recoveryContext === undefined ? [] : executableRecoveryActions(error, recoveryContext);
  const source = item.failedInput?.failedModel;
  const typedRetry = actions.some((action) => action.kind === "retry");
  const mediaRetry = isAcpMediaFailure(error?.code) ? t?.("errorTail.continueWithoutMedia") ?? "Continue without media" : undefined;
  const friendlyCopy = error === undefined ? undefined : timelineErrorCopy(error.code);
  const [rawOpen, setRawOpen] = useState(false);
  const title = friendlyCopy === undefined
    ? item.title ?? t?.("timeline.error") ?? "Error"
    : t?.(friendlyCopy.titleKey) ?? friendlyCopy.titleFallback;
  const message = friendlyCopy === undefined
    ? item.text ?? t?.("timeline.errorUnknownMessage") ?? "The task could not continue because of an unexpected problem."
    : t?.(friendlyCopy.messageKey) ?? friendlyCopy.messageFallback;
  const recoveryHint = friendlyCopy === undefined
    ? undefined
    : t?.(friendlyCopy.recoveryKey) ?? friendlyCopy.recoveryFallback;
  return (
    <article className={cx("timeline-error", error !== undefined && `timeline-error--${error.severity}`)} role="alert">
      <AlertCircle aria-hidden="true" />
      <div><header><strong>{title}</strong><time>{formatDateTime(item.createdAt, locale)}</time></header><p className="timeline-error__message">{message}</p>{source && t && <small>{t("errorTail.failedModel", { provider: source.providerId, model: source.modelId })}</small>}{recoveryHint !== undefined && <p className="timeline-error__recovery">{recoveryHint}</p>}{error !== undefined && <details className="timeline-error__raw" onToggle={(event) => setRawOpen(event.currentTarget.open)}><summary>{rawOpen ? t?.("timeline.hideRawError") ?? "Hide raw error" : t?.("timeline.showRawError") ?? "Show raw error"}</summary><code>{error.code}</code><pre>{error.message}</pre></details>}{error !== undefined && <small>{t?.("timeline.phase", { phase: error.phase, severity: error.severity }) ?? `${error.phase} · ${error.severity}`}</small>}</div>
      {error !== undefined && onRecovery !== undefined && actions.length > 0 && <div className="timeline-error__actions">{actions.map((action) => <Button key={action.id} tone="secondary" onClick={() => onRecovery(error, action)}><RotateCcw aria-hidden="true" />{action.kind === "retry" && mediaRetry ? mediaRetry : action.label || recoveryActionLabel(action.kind, t)}</Button>)}</div>}
      {!typedRetry && error?.retryable === true && onRetry !== undefined && <Button tone="secondary" onClick={() => onRetry(error)}><RotateCcw aria-hidden="true" />{mediaRetry ?? t?.("common.retry") ?? "Retry"}</Button>}
    </article>
  );
}

function recoveryActionLabel(kind: ErrorRecoveryActionView["kind"], t?: Translator): string {
  if (kind === "wait") return t?.("recovery.wait") ?? "Wait and refresh";
  if (kind === "retry") return t?.("common.retry") ?? "Retry";
  if (kind === "resnapshot") return t?.("common.refresh") ?? "Refresh";
  if (kind === "openSession") return t?.("interaction.openTask") ?? "Open task";
  if (kind === "openDiagnostics") return t?.("nav.tools") ?? "Open diagnostics";
  if (kind === "reauthenticate") return t?.("common.settings") ?? "Open settings";
  if (kind === "contactOwner") return t?.("recovery.contactOwner") ?? "Open connection settings";
  if (kind === "abort") return t?.("common.stop") ?? "Stop";
  return t?.("common.continue") ?? "Continue";
}

export function compactionTimelineCopy(item: TimelineItemView, locale: string, t: Translator): { readonly title: string; readonly detail?: string } {
  const title = item.compaction?.state === "started"
    ? t("timeline.compactionStarted")
    : item.compaction?.state === "completed"
      ? t("timeline.compactionCompleted")
      : item.compaction?.state === "noOp"
        ? t("timeline.compactionNoOp")
        : item.compaction?.state === "aborted"
          ? t("timeline.compactionAborted")
          : item.compaction?.state === "failed"
            ? t("timeline.compactionFailed")
            : t("timeline.compactionUpdated");
  if (item.text !== undefined) return { title, detail: item.text };
  const before = item.compaction?.tokensBefore;
  const after = item.compaction?.tokensAfter;
  if (before !== undefined && after !== undefined) return {
    title,
    detail: t("timeline.compactionTokens", { before: before.toLocaleString(locale), after: after.toLocaleString(locale) })
  };
  if (before !== undefined) return { title, detail: t("timeline.compactionTokensBefore", { before: before.toLocaleString(locale) }) };
  if (after !== undefined) return { title, detail: t("timeline.compactionTokensAfter", { after: after.toLocaleString(locale) }) };
  return { title };
}

const SAFE_CONTEXT_HANDOFF_HEADER = "[JOKO SAFE CONTEXT HANDOFF]";

export function contextRebuildTimelineCopy(
  item: TimelineItemView,
  t: Translator
): { readonly label: string; readonly handoffTitle: string } {
  const rebuild = item.contextRebuild;
  const label = rebuild?.reason === "promptTimeout"
    ? t("timeline.contextRebuildLabelTimeout")
    : rebuild?.reason === "manualRestart" ? t("timeline.contextRebuildLabelRestart")
      : t("timeline.contextRebuildLabelOverflow");
  const handoffTitle = rebuild?.handoff.trimStart().startsWith(SAFE_CONTEXT_HANDOFF_HEADER)
    ? t("timeline.contextRebuildHandoffTitleEnglishSource")
    : t("timeline.contextRebuildHandoffTitle");
  return { label, handoffTitle };
}

export function ContextRebuildCard({ item, t }: { readonly item: TimelineItemView; readonly t: Translator }): JSX.Element {
  const [expanded, setExpanded] = useState(false);
  const panelId = useId();
  const handoff = item.contextRebuild?.handoff ?? "";
  const copy = contextRebuildTimelineCopy(item, t);
  return (
    <div className="context-rebuild-card" role="separator" aria-label={copy.label}>
      <div className="context-rebuild-card__separator">
        <span className="context-rebuild-card__line" aria-hidden="true" />
        <button
          type="button"
          className="context-rebuild-card__trigger"
          onClick={() => { if (handoff.length > 0) setExpanded((value) => !value); }}
          aria-expanded={expanded}
          aria-controls={handoff.length > 0 ? panelId : undefined}
          title={handoff.length > 0 ? t("timeline.contextRebuildToggleHint") : undefined}
        >
          <RefreshCw aria-hidden="true" />
          <span>{copy.label}</span>
          {handoff.length > 0 && <ChevronRight className={cx("context-rebuild-card__chevron", expanded && "is-expanded")} aria-hidden="true" />}
        </button>
        <span className="context-rebuild-card__line" aria-hidden="true" />
      </div>
      {expanded && handoff.length > 0 && (
        <div id={panelId} className="context-rebuild-card__handoff">
          <strong>{copy.handoffTitle}</strong>
          <pre>{handoff}</pre>
        </div>
      )}
    </div>
  );
}

function RuntimeHandoffCard({ item, locale }: { readonly item: TimelineItemView; readonly locale: string }): JSX.Element {
  const { ownerKey, readRuntimeHandoff } = useContext(TimelinePersonalizationContext);
  const [detail, setDetail] = useState<{ ownerKey: string; eventId: string; loading: boolean; value?: RuntimeHandoffInspection }>();
  const request = useRef<AbortController | undefined>(undefined);
  const panelId = useId();
  const canRead = readRuntimeHandoff !== undefined;
  const current = canRead && detail?.ownerKey === ownerKey && detail.eventId === item.id ? detail : undefined;
  useEffect(() => () => request.current?.abort(), [ownerKey, canRead, item.id]);
  const handoff = item.runtimeHandoff;
  const metrics = current?.value?.metrics ?? handoff?.metrics;
  const copy = sessionHandoffDetails(locale);
  const label = handoffMessages(locale);
  const title = <><RefreshCw aria-hidden="true" /><span>{label.changed} · {handoff?.fromBackendId} → {handoff?.toBackendId} · {handoff?.modelId}
    {handoff?.resumed && ` · ${label.resumed}`}</span></>;
  const toggle = () => {
    request.current?.abort();
    if (current) { setDetail(undefined); return; }
    if (!readRuntimeHandoff) return;
    const load = new AbortController();
    request.current = load;
    setDetail({ ownerKey, eventId: item.id, loading: true });
    void readRuntimeHandoff(item.id, load.signal).then(value => {
      if (!load.signal.aborted) setDetail({ ownerKey, eventId: item.id, loading: false, value });
    }, () => {
      if (!load.signal.aborted) setDetail({ ownerKey, eventId: item.id, loading: false });
    });
  };
  return <section className="context-rebuild-card" aria-label={label.changed}>
    <div className="context-rebuild-card__separator">
      <span className="context-rebuild-card__line" aria-hidden="true" />
      {canRead ? <button type="button" className="context-rebuild-card__trigger" onClick={toggle}
        aria-label={current ? copy.hide : copy.show} aria-expanded={current !== undefined} aria-controls={current && panelId}>
        {title}<ChevronRight className={cx("context-rebuild-card__chevron", current && "is-expanded")} aria-hidden="true" />
      </button> : <span className="context-rebuild-card__trigger runtime-handoff-marker">{title}</span>}
      <span className="context-rebuild-card__line" aria-hidden="true" />
    </div>
    {(metrics || current) && <div id={panelId} className="context-rebuild-card__handoff">
      {metrics && <strong>{sessionHandoffMetricsLabel(locale, metrics)}</strong>}
      {current?.loading && <span role="status">{copy.loading}</span>}
      {current && !current.loading && (current.value ? <>
        <strong>{current.value.consumed ? copy.consumed : copy.pending}</strong>
        <pre>{current.value.preview}</pre>
      </> : <span role="status">{copy.unavailable}</span>)}
    </div>}
  </section>;
}

export function summarizeRuntimeRecoveryError(detail?: string): string | undefined {
  if (detail === undefined) return undefined;
  const compact = detail
    .replace(/^\s*API Error:\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
  if (compact.length === 0) return undefined;
  const firstSentence = compact.split(/(?<=[.。!?！？])\s/)[0] ?? compact;
  return firstSentence.length > 72 ? `${firstSentence.slice(0, 71)}…` : firstSentence;
}

export function RuntimeRecoveryBlock({ item, t }: { readonly item: TimelineItemView; readonly t: Translator }): JSX.Element {
  const recovery = item.runtimeRecovery;
  const [expanded, setExpanded] = useState(false);
  const panelId = useId();
  if (recovery === undefined) return <></>;
  const live = recovery.state === "waiting" || recovery.state === "running";
  const succeeded = recovery.state === "succeeded";
  const failed = recovery.state === "failed" || recovery.state === "exhausted";
  const label = live
    ? t("timeline.runtimeRecoveryPending", { attempt: recovery.attempt, total: recovery.maximumAttempts })
    : succeeded
      ? t("timeline.runtimeRecoverySucceeded")
      : failed
        ? t("timeline.runtimeRecoveryFailed")
        : t("timeline.runtimeRecoveryNeutral");
  const summary = summarizeRuntimeRecoveryError(recovery.error.message);
  const canExpand = recovery.error.message.length > 0 || recovery.attempt > 0 || recovery.sessionTotal > 0;
  return (
    <div className="runtime-recovery-row" data-state={recovery.state}>
      <button
        type="button"
        className="runtime-recovery-row__trigger"
        onClick={canExpand ? () => setExpanded((value) => !value) : undefined}
        aria-expanded={canExpand ? expanded : undefined}
        aria-controls={canExpand ? panelId : undefined}
        disabled={!canExpand}
      >
        <span className="runtime-recovery-row__state" aria-hidden="true">
          {live
            ? <Spinner label={label} />
            : succeeded
              ? <Check />
              : failed
                ? <X />
                : <RefreshCw />}
        </span>
        <span className="runtime-recovery-row__label">{label}</span>
        {summary !== undefined && <span className="runtime-recovery-row__summary" title={summary}>{summary}</span>}
        <span className="runtime-recovery-row__spacer" />
        <span className="runtime-recovery-row__chevron" aria-hidden="true">
          {canExpand ? (expanded ? <ChevronDown /> : <ChevronRight />) : null}
        </span>
      </button>
      {canExpand && expanded && (
        <div id={panelId} className="runtime-recovery-row__details">
          {recovery.error.message.length > 0 && <>
            <div className="runtime-recovery-row__detail-label">{t("timeline.runtimeRecoveryReason")}</div>
            <pre>{recovery.error.message}</pre>
          </>}
          <div className="runtime-recovery-row__meta">
            <span>{t("timeline.runtimeRecoveryAttempt", { attempt: recovery.attempt, total: recovery.maximumAttempts })}</span>
            <span>{t("timeline.runtimeRecoverySessionTotal", { count: recovery.sessionTotal })}</span>
          </div>
        </div>
      )}
    </div>
  );
}

const OBJECTIVE_LIFECYCLE_LABEL: Record<NonNullable<TimelineItemView["objectiveLifecycle"]>["action"], MessageKey> = {
  started: "timeline.objective.started",
  replaced: "timeline.objective.replaced",
  paused: "timeline.objective.paused",
  resumed: "timeline.objective.resumed",
  completed: "timeline.objective.completed",
  blocked: "timeline.objective.blocked",
  limited: "timeline.objective.limited",
  dispatchUnknown: "timeline.objective.dispatchUnknown",
  cleared: "timeline.objective.cleared"
};

export function ObjectiveLifecycleBlock({ item, locale, t }: {
  readonly item: TimelineItemView;
  readonly locale: string;
  readonly t: Translator;
}): JSX.Element {
  const lifecycle = item.objectiveLifecycle;
  if (lifecycle === undefined) return <></>;
  const label = t(OBJECTIVE_LIFECYCLE_LABEL[lifecycle.action]);
  const attention = lifecycle.action === "blocked" || lifecycle.action === "limited" || lifecycle.action === "dispatchUnknown";
  const success = lifecycle.action === "completed";
  const showMetrics = !["started", "replaced"].includes(lifecycle.action)
    || lifecycle.turnsUsed > 0
    || lifecycle.tokensUsed > 0
    || lifecycle.elapsedMs > 0;
  return <article
    className={cx("objective-lifecycle-row", attention && "objective-lifecycle-row--attention", success && "objective-lifecycle-row--success")}
    data-action={lifecycle.action}
    role="note"
    aria-label={label}
  >
    <Target aria-hidden="true" />
    <div className="objective-lifecycle-row__body">
      <strong>{label}</strong>
      {lifecycle.objectiveText !== undefined && <p className="objective-lifecycle-row__objective">{lifecycle.objectiveText}</p>}
      {showMetrics && <div className="objective-lifecycle-row__meta">
        <span>{t("timeline.objective.turns", { count: lifecycle.turnsUsed })}</span>
        <span>{t("timeline.objective.tokens", { count: lifecycle.tokensUsed.toLocaleString(locale) })}</span>
        <span>{t("timeline.objective.elapsed", { duration: formatObjectiveLifecycleElapsed(lifecycle.elapsedMs) })}</span>
      </div>}
      {lifecycle.reason !== undefined && <p className="objective-lifecycle-row__reason">{lifecycle.reason}</p>}
    </div>
    <time>{formatDateTime(item.createdAt, locale)}</time>
  </article>;
}

function formatObjectiveLifecycleElapsed(milliseconds: number): string {
  const total = Math.max(0, Math.floor(milliseconds / 1_000));
  const seconds = total % 60;
  const minutes = Math.floor(total / 60) % 60;
  const hours = Math.floor(total / 3_600);
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  return `${seconds}s`;
}

function NoticeBlock({ item, icon, title, detail, locale, accent = false }: { readonly item: TimelineItemView; readonly icon: JSX.Element; readonly title: string; readonly detail?: string; readonly locale: string; readonly accent?: boolean }): JSX.Element {
  const body = detail ?? item.text;
  return <article className={cx("notice-block", accent && "notice-block--accent")}><span aria-hidden="true">{icon}</span><div><strong>{title}</strong>{body !== undefined && <p>{body}</p>}</div><time>{formatDateTime(item.createdAt, locale)}</time></article>;
}

function PartnerTaskReceiptCard({ receipt, createdAt, locale }: {
  readonly receipt: PartnerSessionTaskReceiptView; readonly createdAt: number; readonly locale: string;
}): JSX.Element {
  const conversation = usePartnerConversation();
  const open = conversation?.editable ? conversation.openObservedTask : undefined;
  const child = receipt.taskSessionId;
  const summary = receipt.result || receipt.error;
  return <article className="notice-block partner-task-receipt" data-partner-task-status={receipt.status}>
    <span aria-hidden="true"><ListChecks /></span>
    <div><strong>{receipt.title}</strong>
      <p>{partnerSessionTaskReceiptLabel(locale, receipt.status)} · #{receipt.execution}</p>
      {summary && <p>{summary}</p>}
      {child !== undefined && open !== undefined && <Button tone="ghost" onClick={() => open(child)}>{partnerSessionTaskMessages(locale).open}</Button>}
    </div>
    <time>{formatDateTime(createdAt, locale)}</time>
  </article>;
}

function InteractionAnswerBlock({ item, t }: { readonly item: TimelineItemView; readonly t: Translator }): JSX.Element {
  const interaction = item.interaction;
  if (interaction === undefined) return <></>;
  const questions = interaction.questions.length > 0
    ? interaction.questions
    : [{ id: interaction.id, question: interaction.prompt }];
  return (
    <article className="interaction-answer" data-user-msg-id={item.id} data-message-client-id={item.id} aria-label={interaction.title}>
      {questions.map((question, index) => {
        const values = question.answer?.kind === "text"
          ? question.answer.values
          : question.answer?.kind === "boolean"
            ? [question.answer.value ? t("common.yes") : t("common.no")]
            : [];
        return (
          <section key={question.id} className={cx(index > 0 && "interaction-answer__pair--divided")}>
            {question.question !== "" && <div className="interaction-answer__line"><span aria-hidden="true">Q</span><p>{question.question}</p></div>}
            <div className="interaction-answer__line interaction-answer__line--answer"><span aria-hidden="true"><Check /></span><div>{values.length === 0
                ? <em>{t("timeline.skippedAnswer")}</em>
                : values.map((value, valueIndex) => <p key={valueIndex}>{value}</p>)}</div></div>
          </section>
        );
      })}
    </article>
  );
}

function BackgroundBlock({ item, locale, t }: { readonly item: TimelineItemView; readonly locale: string; readonly t: Translator }): JSX.Element {
  const task = item.background;
  const subagents = useContext(TimelineSubagentContext);
  const run = task === undefined ? undefined : subagents.runs.get(task.id);
  const detail = task === undefined ? undefined : subagents.details.get(task.id);
  if (task !== undefined && run !== undefined) return <SubagentInlineCard task={task} run={run} detail={detail} t={t} onOpen={subagents.onOpen} onStop={subagents.onStop} />;
  return (
    <article className="background-block">
      <CircleDotDashed className={task?.state === "running" ? "spin-slow" : ""} aria-hidden="true" />
      <div><strong>{task?.title ?? item.title ?? t("timeline.background")}</strong><p>{task?.detail ?? item.text}</p></div>
      {task !== undefined && <Pill tone={task.state === "failed" ? "danger" : task.state === "completed" ? "success" : "neutral"}>{task.state}</Pill>}
      <time>{formatDateTime(item.createdAt, locale)}</time>
    </article>
  );
}

function StatusBlock({ item, locale }: { readonly item: TimelineItemView; readonly locale: string }): JSX.Element {
  return <div className="status-block" role="status"><CircleDotDashed className={item.streaming ? "spin-slow" : ""} aria-hidden="true" /><span>{item.title ?? item.text ?? "…"}</span><time>{formatDateTime(item.createdAt, locale)}</time></div>;
}

export { sessionMessageDeepLink };

function ToolIcon({ name }: { readonly name: string }): JSX.Element {
  const normalized = name.toLowerCase();
  if (normalized.includes("bash") || normalized.includes("shell") || normalized.includes("command")) return <Terminal aria-hidden="true" />;
  if (normalized.includes("write") || normalized.includes("edit") || normalized.includes("file")) return <FileOutput aria-hidden="true" />;
  if (normalized.includes("task") || normalized.includes("agent")) return <Box aria-hidden="true" />;
  return <Wrench aria-hidden="true" />;
}

function toolStateLabel(state: NonNullable<TimelineItemView["tool"]>["state"], t: Translator): string {
  switch (state) {
    case "requested": return t("timeline.requested");
    case "waiting": return t("timeline.waitingPermission");
    case "running": return t("timeline.running");
    case "succeeded": return t("timeline.completed");
    case "failed": return t("timeline.failed");
    case "aborted": return t("timeline.aborted");
  }
}

export function WindowedText({ text, label, quoteToolOutputId }: { readonly text: string; readonly label: string; readonly quoteToolOutputId?: string }): JSX.Element {
  const scrollRef = useRef<HTMLDivElement>(null);
  const rows = useMemo(() => windowedTextRows(text), [text]);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 18,
    overscan: 8
  });
  if (text.length <= 16_384) return <pre data-selection-quote-tool-output={quoteToolOutputId}>{text}</pre>;
  return (
    <div ref={scrollRef} className="windowed-output" role="region" aria-label={label} tabIndex={0} data-selection-quote-tool-output={quoteToolOutputId}>
      <div className="windowed-output__virtual" style={{ height: `${virtualizer.getTotalSize()}px` }}>
        {virtualizer.getVirtualItems().map((row) => <pre key={row.key} ref={virtualizer.measureElement} data-index={row.index} style={{ transform: `translateY(${row.start}px)` }}>{rows[row.index]}</pre>)}
      </div>
    </div>
  );
}

export function windowedTextRows(value: string): readonly string[] {
  const rows: string[] = [];
  for (const line of value.split("\n")) {
    if (line.length === 0) rows.push(" ");
    else for (let offset = 0; offset < line.length; offset += 320) rows.push(line.slice(offset, offset + 320));
  }
  return rows.length === 0 ? [""] : rows;
}

function estimateRenderHeight(item: TimelineRenderItem | undefined): number {
  if (item?.type === "derivationOrigin") return 54;
  if (item?.type === "work") {
    if (!item.running) return 54;
    return 54 + item.visibleChildren.reduce((height, child) => height + Math.min(128, estimateHeight(child)), 0);
  }
  return estimateHeight(item?.item);
}

function estimateHeight(item: TimelineItemView | undefined): number {
  if (item === undefined) return 80;
  if (item.kind === "user" || item.kind === "assistant") return Math.min(420, 92 + (item.text?.length ?? 0) * 0.25);
  if (item.kind === "objective") return Math.min(260, 76 + ((item.objectiveLifecycle?.objectiveText?.length ?? 0) + (item.objectiveLifecycle?.reason?.length ?? 0)) * 0.2);
  if (item.kind === "tool" || item.kind === "toolResult") return 112;
  if (item.kind === "image") return 300;
  return 76;
}

function timelineRowContains(row: HTMLElement, itemId: string): boolean {
  if (row.dataset.timelineItemId === itemId) return true;
  return row.dataset.timelineItemIds?.split(" ").includes(itemId) === true;
}

function rememberWorkGroupExpansion(key: string, expanded: boolean): void {
  if (workGroupExpansion.has(key)) workGroupExpansion.delete(key);
  workGroupExpansion.set(key, expanded);
  while (workGroupExpansion.size > 512) {
    const oldest = workGroupExpansion.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    workGroupExpansion.delete(oldest);
  }
}

interface TimelineMarkdownRenderActions {
  readonly referenceActions: TimelineReferenceActions;
  readonly onWordFadeSettled?: (event: { readonly animationName: string; readonly currentTarget: { readonly dataset: DOMStringMap } }) => void;
}

const TimelineMarkdownRenderContext = createContext<TimelineMarkdownRenderActions | undefined>(undefined);

function useTimelineMarkdownRenderActions(): TimelineMarkdownRenderActions {
  const actions = useContext(TimelineMarkdownRenderContext);
  if (actions === undefined) throw new Error("Markdown renderer actions are unavailable.");
  return actions;
}

// Keep renderer types stable while current actions flow through their context.
// Fresh application callbacks must not remount selected words or restart fades.
const SAFE_MARKDOWN_COMPONENTS: Components = {
    pre: ({ children, node: _node, ...props }) => {
      const { referenceActions } = useTimelineMarkdownRenderActions();
      const { t } = referenceActions;
      const first = Array.isArray(children) ? children[0] : children;
      if (isValidElement(first)) {
        const className = (first.props as { readonly className?: string }).className;
        if (className?.split(/\s+/u).includes("language-mermaid") === true) {
          return <TimelineMermaidBlock ownerKey={JSON.stringify([referenceActions.ownerKey, referenceActions.sessionId])} source={timelineMarkdownNodeText((first.props as { readonly children?: ReactNode }).children).replace(/\n$/u, "")} onSendToChat={referenceActions.onWorkspaceImageToComposer} t={t} />;
        }
        return <TimelineCodeBlock ownerKey={JSON.stringify([referenceActions.ownerKey, referenceActions.sessionId])} source={timelineMarkdownNodeText((first.props as { readonly children?: ReactNode }).children)} codeClassName={className} t={t} />;
      }
      return <pre {...props}>{children}</pre>;
    },
    table: ({ children, node, ...props }) => {
      const { referenceActions } = useTimelineMarkdownRenderActions();
      return <TimelineCopyAsImageBlock ownerKey={JSON.stringify([referenceActions.ownerKey, referenceActions.sessionId])} sourceKey={JSON.stringify(node)} imageName="table.png" onSendToChat={referenceActions.onWorkspaceImageToComposer} className="timeline-copy-block--table" contentClassName="timeline-copy-block__scroll" extractPlainText={timelineTableToTsv} t={referenceActions.t}>
        <table {...props}>{children}</table>
      </TimelineCopyAsImageBlock>;
    },
    span: ({ children, className, node, ...props }) => {
      const { referenceActions, onWordFadeSettled } = useTimelineMarkdownRenderActions();
      const messageSlot = (props as Record<string, unknown>)["data-joko-message"];
      if (typeof messageSlot === "string") return <ExtensionMessageSlot name={messageSlot} />;
      const wordFadeKey = (props as Record<string, unknown>)["data-wf-key"];
      const startedAt = Number((props as Record<string, unknown>)["data-wf-started-at"]);
      if (typeof wordFadeKey === "string" && Number.isFinite(startedAt)) {
        return <TimelineFadeElement as="span" {...props} startedAt={startedAt} className={className} onAnimationEnd={onWordFadeSettled}>{children}</TimelineFadeElement>;
      }
      const content = <span
        className={className}
        {...props}
        onAnimationEnd={typeof wordFadeKey === "string" && onWordFadeSettled !== undefined
          ? (event) => onWordFadeSettled(event)
          : undefined}
      >{children}</span>;
      return className?.split(/\s+/u).includes("katex-display") === true
        ? <TimelineCopyAsImageBlock ownerKey={JSON.stringify([referenceActions.ownerKey, referenceActions.sessionId])} sourceKey={JSON.stringify(node)} imageName="formula.png" onSendToChat={referenceActions.onWorkspaceImageToComposer} className="timeline-copy-block--math" extractPlainText={timelineMathToLatex} t={referenceActions.t}>{content}</TimelineCopyAsImageBlock>
        : content;
    },
    li: ({ node: _node, ...props }) => {
      const startedAt = Number((props as Record<string, unknown>)["data-wf-started-at"]);
      return Number.isFinite(startedAt) ? <TimelineFadeElement as="li" {...props} startedAt={startedAt} /> : <li {...props} />;
    },
    a: ({ children, href, node: _node, ...props }) => {
      const { referenceActions } = useTimelineMarkdownRenderActions();
      return <TimelineMarkdownLink href={href} actions={referenceActions} anchorProps={props}>{children}</TimelineMarkdownLink>;
    },
    img: ({ src, alt }) => {
      const { referenceActions } = useTimelineMarkdownRenderActions();
      const searchOnly = useContext(TimelineSearchOnly);
      return searchOnly ? null : <TimelineMarkdownImage src={src} alt={alt} actions={referenceActions} t={referenceActions.t} />;
    }
};

function timelineMarkdownNodeText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number" || typeof node === "bigint") return String(node);
  if (Array.isArray(node)) return node.map(timelineMarkdownNodeText).join("");
  return isValidElement(node) ? timelineMarkdownNodeText((node.props as { readonly children?: ReactNode }).children) : "";
}
