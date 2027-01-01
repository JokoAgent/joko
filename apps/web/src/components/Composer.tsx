import type { DragEvent, JSX, ReactNode, RefObject } from "react";
import { builtinSkillIntentForText } from "../builtin-skill-intent.js";
import { useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { JSONContent } from "@tiptap/core";
import {
  AlertTriangle,
  AtSign,
  CircleCheck,
  CircleStop,
  Clock3,
  Image as ImageIcon,
  MessageSquarePlus,
  Paperclip,
  ScanLine,
  Send,
  Sparkles,
  Terminal,
  X,
  Zap
} from "lucide-react";
import type { AppController } from "../controller.js";
import { taskSourceKey } from "../task-sharing.js";
import { capabilityNames, partnerResumeMessages, providerGroupRebalanceMessages, type ProviderGroupRebalanceView } from "@joko/contracts";
import type { ComposerSendShortcutPreference } from "../local-state.js";
import { modelSourceAccess } from "../model-source-access.js";
import { extraDirectoryAccessChoices } from "../extra-directory-access.js";
import { remapComposerInlineMentionReplacement } from "../composer-mention-ranges.js";
import { ModelSourceNotice } from "./ModelSourceNotice.js";
import { PersonalDevelopmentSettings, rememberPersonalDevelopmentDoctor, type PersonalDevelopmentLaunch } from "./PersonalDevelopmentSettings.js";
import { usePartnerConversation } from "./PartnerConversation.js";
import type { ArtifactReferenceCatalogItemView, AttachmentDraft, BackendView, BrowserCommentDraftItem, ComposerDraft, ComposerMentionDraft, ComposerMessageMentionDraft, ComposerSelectionQuoteDraft, DeliveryMode, ExtraDirectoryView, QueueControlView, QueueItemView, RuntimeCommandView, SessionResourceView, SessionView, UsageTokensView, WorkspaceView } from "../model.js";
import { browserCommentPreviewTag, removeBrowserCommentAndRepairChains } from "../browser-comment-draft.js";
import { mergeRejectedComposerDraft } from "../composer-draft-recovery.js";
import { checkPairedDraftRoundTrip } from "@joko/contracts";
import { draftLabels, followPairedDraft, type DraftNotice } from "@joko/connection-transport";
import { decodeWebDraft, encodeWebDraft } from "../paired-composer-draft.js";
import { sha256HexSync as draftDigest } from "../web-crypto.js";
import { composerDraftIsEmpty, appendQuoteToComposerDocument, appendTextToComposerDocument, composerDirectoryReferencesAllowed, composerDocumentEndsWithWhitespace, composerDocumentIsEmpty, composerDocumentKeepingQuotes, composerDocumentPlainText, composerDocumentQuotes, emptyComposerDocument, normalizeComposerDocument, plainTextToComposerDocument } from "../composer-quote-document.js";
import { advertisedQueueDeliveryModes } from "./backend-control-capabilities.js";
import { upsertComposerMention } from "../message-reference.js";
import { normalizeSelectionQuoteDrafts } from "../selection-quote.js";
import { randomUuid } from "../web-crypto.js";
import { pendingInputError } from "../task-input-admission.js";
import { TaskInputDelivery } from "./TaskInputDelivery.js";
import { promptRecommendationStore } from "../prompt-recommendation-store.js";
import { ComposerOperationGuard, hasComposerModifier, currentComposerPlatform, getComposerSendShortcutLabel, multilineComposerDocument, preferredComposerDeliveryMode, resolveComposerAttachmentPolicy, resolveComposerEnterIntent, resolveComposerEscapeIntent, resolveComposerHistoryKey, resolveComposerPaletteKey, resolveUserShellDraft, type ComposerOwnershipToken, type ComposerSubmissionKind } from "./composer-behavior.js";
import { ComposerRunningSendButton } from "./ComposerRunningSendButton.js";
import { QueueStrip, deliveryLabel, isHiddenSystemQueueItem, type QueueStripActions } from "./QueueStrip.js";
import { composerBuiltInCommand, composerCommandItems, taskExtensionCommands, detectComposerCommandActivation, filterComposerPaletteItems, replaceComposerCommandRun, runtimeCommandOwnsApplicationCommand, type ComposerCommandActivation, type ComposerPaletteItem } from "./composer-palette.js";
import { ComposerInlineMentionPanel } from "./composer-inline-mention-panel.js";
import { ComposerAddMenu } from "./ComposerAddMenu.js";
import { extensionDraftOwner } from "./extension-draft.js";
import { authenticatedConnectionKey } from "../connection-owner.js";
import { taskCaptureAddress, useRegionCaptureComposer } from "../region-capture-composer.js";
import { ExtensionComposerPet, ExtensionHostUiSlot, useExtensionComposerScope, usePluginApprovalPending } from "./ExtensionHostUi.js";
import { useExtensionComposer, type PluginSuggestion } from "./extension-composer.js";
import { ComposerAttachmentTray } from "./ComposerAttachmentTray.js";
import { editImageAttachment } from "../image-attachment.js";
import { composerCaretTextOffset, composerDirectoryQueryToken, composerMentionCatalog, composerMentionNeedsTrailingSeparator, composerMentionsFromRanges, composerSelectionTextRange, detectComposerInlineMention, firstEnabledComposerMentionIndex, remapComposerInlineMentionRanges, replaceComposerDocumentTextRange, resolveComposerInlineMentionKey, resolveComposerMentionResults, restoreComposerInlineMentionRanges, setComposerCaretTextOffset, type ComposerInlineMentionActivation, type ComposerInlineMentionRange, type ComposerMentionCatalogItem, type ComposerMentionProviderState } from "./composer-inline-mention.js";
import { workspacePathStyleForRoot } from "./workspace-tree-state.js";
import { composerMentionsAllowed, resolveComposerMentionPolicy } from "../composer-mention-policy.js";
import { ContextCapacityRing } from "./ContextCapacityRing.js";
import { SessionUsageChip } from "./SessionUsageChip.js";
import { ProviderAccountBalance } from "./ProviderAccountBalance.js";
import { TaskProviderAccountUsage } from "./ProviderAccountUsage.js";
import { ProviderAccountResets } from "./ProviderAccountResets.js";
import { PluginEngineAccounts } from "./PluginEngineAccounts.js";
import { SessionContextBudget } from "./SessionContextBudget.js";
import { ComposerRichTextEditor, type ComposerRichTextEditorHandle } from "./ComposerRichTextEditor.js";
import type { ComposerRouteReferenceAttrs } from "./ComposerRouteReferenceNode.js";
import { ComposerPastedTextDialog, type ComposerPastedTextDialogTarget } from "./ComposerPastedTextDialog.js";
import { objectiveDialogRequestMatchesOwner, type ObjectiveDialogHandoffRequest } from "./ObjectiveIndicator.js";
import { countComposerPasteLines } from "./composer-paste-pipeline.js";
import { resolveComposerRouteReferenceFromRuntime } from "./composer-route-reference-runtime.js";
import { classifyComposerInternalDrop } from "./composer-internal-drop.js";
import { isComposerBlankPointerTarget } from "./composer-blank-focus.js";
import { shouldAutoFocusComposer } from "./composer-auto-focus.js";
import { isPromptRecommendationAcceptKey, PromptRecommendationEditorFrame, shouldShowPromptRecommendation } from "./PromptRecommendationOverlay.js";
import type { RunAction, Translator } from "./types.js";
import { Button, IconButton, Modal, Pill, SegmentedControl, cx, CheckboxControl, SelectControl, formatBytes } from "./ui.js";
import { useDraftVoiceInput } from "./use-draft-voice-input.js";
import { useHeldVoiceInput } from "./use-held-voice-input.js";
import { GAMEPAD_SKILL_EVENT, useGamepadVoiceInput } from "../gamepad-client.js";
import { currentGamepadTaskRoot, useGamepadActions } from "../gamepad-actions.js";
import { isGamepadSkillBinding, type GamepadSkillBinding } from "../gamepad-input.js";
import { useAppInputComposerOwner, type AppInputSkillIdentity } from "../app-input-owners.js";
import { VoiceInputButton } from "./VoiceInputButton.js";
import { DesktopVoiceConversationEntry } from "./DesktopVoiceConversation.js";
import { VoiceInputOverlay } from "./VoiceInputOverlay.js";
import { applyVoiceDraftResult, createVoiceDraftFence } from "./voice-draft-fence.js";
import { createVoiceInsertedEditTracker } from "./voice-inserted-edit.js";
import { useVoiceDictionaryLearning } from "./use-voice-dictionary-learning.js";
import { ComposerAttachmentPicker, type ComposerAttachmentPickerRequirement } from "../composer-attachment-picker.js";
import { resourceKindsForBackend } from "../resource-capabilities.js";
import { composerDocumentIsPlainTextInvocation, requireStartedSkillLearningRun } from "../skill-learning-command.js";

export interface ComposerHistoryEntry {
  readonly text: string;
  readonly editorDocument: JSONContent;
}

export type PrepareRewindDraft = (isRewindCurrent: () => boolean, onPreparedRevision?: (revision: number) => void) => Promise<((text: string) => Promise<void>) | undefined>;

export interface RewindDraftContinuation {
  readonly sourceGeneration: bigint;
  readonly revision: number;
  readonly text: string;
  readonly isCurrent: () => boolean;
  readonly confirmation?: { readonly generation: bigint; readonly readGeneration: () => Promise<bigint | undefined> };
  readonly finish: (error?: unknown) => void;
}

interface ComposerWorkspaceMentionIndex {
  readonly workspaceId: string;
  readonly status: "loading" | "ready" | "error";
  readonly paths: readonly string[];
  readonly truncated: boolean;
  readonly error?: string;
}

interface PendingComposerDraftSave {
  readonly paired?: import("../paired-draft-outbox.js").PairedDraftTask;
  readonly ownerKey: string;
  readonly serverId: string | undefined;
  readonly profileId: string | undefined;
  readonly surface: object;
  readonly ownerDocument: Document;
  readonly sessionId: string;
  readonly controller: AppController;
  readonly guard: ComposerOperationGuard;
  readonly token: ComposerOwnershipToken;
  readonly draft: ComposerDraft;
  queued: boolean;
}

export interface ComposerSelectionQuoteInsertion {
  readonly id: number;
  readonly sessionId: string;
  readonly quotes: readonly ComposerSelectionQuoteDraft[];
  readonly onApplied?: () => void;
}

export function Composer({ controller, session, backend, sessionUsage, readOnly: taskReadOnly = false, canAddWholeMessageReference, runtimeCatalogPending = false, autoFocus = true, focusRequest, queue, queueControl, workspace, extraDirectories, resources, artifacts, sessions, commands, messageHistory, controls, runningStatus, messageMentionInsertion, selectionQuoteInsertion, attachmentInsertion, rewindDraftRef, rewindDraftContinuation, objectiveDialogHandoff, t, runAction, onLocalSend, onDraftMutation, onOpenObjective, onObjectiveDialogHandoffRejected, onStop, stopInFlight = false, onCompact, onJumpToMessage }: {
  readonly controller: AppController;
  readonly session: SessionView;
  readonly backend?: BackendView;
  readonly sessionUsage?: UsageTokensView;
  /** Reviewer tasks keep the composer visible but freeze every mutation. */
  readonly readOnly?: boolean;
  readonly runtimeCatalogPending?: boolean;
  readonly canAddWholeMessageReference?: boolean;
  readonly autoFocus?: boolean;
  /** Monotonic request used by adjacent controls to return focus to the editor. */
  readonly focusRequest?: () => boolean;
  readonly queue: readonly QueueItemView[];
  readonly queueControl?: QueueControlView;
  readonly workspace?: WorkspaceView;
  readonly extraDirectories: readonly ExtraDirectoryView[];
  readonly resources: readonly SessionResourceView[];
  readonly artifacts?: readonly ArtifactReferenceCatalogItemView[];
  readonly sessions?: readonly SessionView[];
  readonly commands: readonly RuntimeCommandView[];
  readonly messageHistory: readonly ComposerHistoryEntry[];
  readonly controls?: ReactNode;
  readonly runningStatus?: ReactNode;
  readonly messageMentionInsertion?: { readonly id: number; readonly sessionId: string; readonly mention: ComposerMessageMentionDraft; readonly inline?: ComposerRouteReferenceAttrs };
  readonly selectionQuoteInsertion?: ComposerSelectionQuoteInsertion;
  readonly attachmentInsertion?: import("../file-attachment-insertion.js").FileAttachmentInsertion;
  readonly rewindDraftRef?: RefObject<PrepareRewindDraft | null>;
  readonly rewindDraftContinuation?: RewindDraftContinuation;
  readonly objectiveDialogHandoff?: ObjectiveDialogHandoffRequest;
  readonly t: Translator;
  readonly runAction: RunAction;
  readonly onLocalSend: (sessionId: string) => void;
  readonly onDraftMutation?: () => void;
  readonly onOpenObjective?: (onSaved: () => void, handoff?: ObjectiveDialogHandoffRequest) => void;
  readonly onObjectiveDialogHandoffRejected?: (requestId: string) => void;
  readonly onStop?: () => void;
  readonly stopInFlight?: boolean;
  readonly onCompact?: () => void;
  readonly onJumpToMessage?: (eventId: string) => void;
}): JSX.Element {
  const [text, setText] = useState("");
  const [voiceDictation, setVoiceDictation] = useState(false);
  const voiceDictationRef = useRef(false);
  const updateVoiceDictation = useCallback((next: boolean) => {
    voiceDictationRef.current = next;
    setVoiceDictation(next);
  }, []);
  useLayoutEffect(() => {
    if (text.trim() === "" && voiceDictationRef.current) updateVoiceDictation(false);
  }, [text, updateVoiceDictation]);
  const [prewarmInputOwner, setPrewarmInputOwner] = useState<object>();
  const sourceKey = taskSourceKey(controller.state.taskSource ?? { kind: "own" });
  const provisionalGeneration = session.provisionalDraftId === undefined ? undefined : session.generation;
  // A live read can resume an existing task while its draft is being edited.
  const draftPrewarmOwner = useMemo(() => ({}), [controller.state.activeProfile?.serverId, controller.state.activeProfile?.id,
    controller.state.connectionGeneration, sourceKey, session.id, session.backendId, session.targetId, session.provisionalDraftId, provisionalGeneration]);
  const partnerConversation = usePartnerConversation();
  const partnerConversationRef = useRef(partnerConversation);
  partnerConversationRef.current = partnerConversation;
  const guest = controller.state.sessionAccess?.role === "guest";
  const readOnly = taskReadOnly || partnerConversation?.partner?.lifecycle === "paused";
  const partnerPresentation = partnerConversation !== undefined && partnerConversation.kind !== "task";
  const offline = controller.state.connectionState === "offline";
  const offlineOrdinaryTask = offline && !partnerPresentation;
  const [gamepadSkillError, setGamepadSkillError] = useState<string>();
  const [editorDocument, setEditorDocument] = useState<JSONContent>(emptyComposerDocument);
  const [attachments, setAttachments] = useState<readonly AttachmentDraft[]>([]);
  const [browserComments, setBrowserComments] = useState<readonly BrowserCommentDraftItem[]>([]);
  const [mentions, setMentions] = useState<readonly ComposerMentionDraft[]>([]);
  const [inlineMentionRanges, setInlineMentionRanges] = useState<readonly ComposerInlineMentionRange[]>([]);
  const [inlineMentionActivation, setInlineMentionActivation] = useState<(ComposerInlineMentionActivation & { readonly source: "typed" | "button" })>();
  const [inlineMentionActiveIndex, setInlineMentionActiveIndex] = useState(0);
  const [extraDirectoryIds, setExtraDirectoryIds] = useState<readonly string[] | undefined>();
  const builtinSkillIntentRef = useRef<ComposerDraft["builtinSkillIntent"]>(undefined);
  const [attachmentError, setAttachmentError] = useState<string>();
  const [draftDeliveryMode, setDeliveryMode] = useState<DeliveryMode>();
  const [settledDraftRead, setSettledDraftRead] = useState<object>();
  const [saved, setSaved] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [palette, setPalette] = useState<"add" | "mention" | "commands">();
  const [commandActivation, setCommandActivation] = useState<ComposerCommandActivation>();
  const [commandActiveIndex, setCommandActiveIndex] = useState(0);
  const [resourceCommandPending, setResourceCommandPending] = useState(false);
  const paletteRef = useRef(palette);
  paletteRef.current = palette;
  const [workspaceMentionIndex, setWorkspaceMentionIndex] = useState<ComposerWorkspaceMentionIndex>();
  const [workspaceMentionReload, setWorkspaceMentionReload] = useState(0);
  const [queueExpandedSessionId, setQueueExpandedSessionId] = useState<string>();
  const [bashMode, setBashMode] = useState(false);
  const [bashExcluded, setBashExcluded] = useState(false);
  const [submissionKind, setSubmissionKind] = useState<ComposerSubmissionKind>();
  const [historyIndex, setHistoryIndex] = useState(-1);

  const [pastedTextTarget, setPastedTextTarget] = useState<ComposerPastedTextDialogTarget>();
  const [commandHelpOpen, setCommandHelpOpen] = useState(false);
  const [personalDevelopmentLaunch, setPersonalDevelopmentLaunch] = useState<(PersonalDevelopmentLaunch & { readonly sessionId: string; readonly owner: object })>();
  const richEditorRef = useRef<ComposerRichTextEditorHandle>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const composerStackRef = useRef<HTMLDivElement>(null);
  const [voiceRoot, setVoiceRoot] = useState<HTMLDivElement>();
  const bindComposer = useCallback((node: HTMLDivElement | null) => { composerStackRef.current = node; setVoiceRoot(node ?? undefined); }, []);
  const requestComposerFrame = useCallback((callback: FrameRequestCallback): number | undefined => {
    const ownerWindow = composerStackRef.current?.ownerDocument.defaultView;
    return ownerWindow?.requestAnimationFrame(callback);
  }, []);
  const [voiceSendTarget, setVoiceSendTarget] = useState<HTMLButtonElement>();
  const bindVoiceSend = useCallback((node: HTMLButtonElement | null) => setVoiceSendTarget(node ?? undefined), []);
  const voiceCaretRef = useRef<number | undefined>(undefined);
  const focusAnchorRef = useRef<Element | null>(null);
  const replyDragRef = useRef<number | undefined>(undefined);
  const controllerRef = useRef(controller);
  controllerRef.current = controller;
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const browserCommentsRef = useRef(browserComments);
  browserCommentsRef.current = browserComments;
  const mentionsRef = useRef(mentions);
  mentionsRef.current = mentions;
  const operationGuard = useMemo(() => new ComposerOperationGuard(), [controller.getArtifactUrl, session.generation]);
  const attachmentPicker = useMemo(() => new ComposerAttachmentPicker(), []);
  const operationGuardRef = useRef(operationGuard);
  operationGuardRef.current = operationGuard;
  operationGuardRef.current.activate(session.id);
  const markDraftEdited = (sessionId: string): void => {
    setPrewarmInputOwner(draftPrewarmOwner);
    operationGuardRef.current.markDraftEdited(sessionId);
    onDraftMutation?.();
  };
  const draftSaveChainRef = useRef<Promise<void>>(Promise.resolve());
  const composerMountedRef = useRef(false);
  const pendingDraftSaveRef = useRef<PendingComposerDraftSave | undefined>(undefined);
  const persistedRewindDraftRef = useRef<{ readonly ownerKey: string; readonly guard: ComposerOperationGuard; readonly token: ComposerOwnershipToken; readonly draft: ComposerDraft } | undefined>(undefined);
  const draftSaveSurfaceRef = useRef<object | undefined>(undefined);
  const savedDraftTimerRef = useRef<number | undefined>(undefined);
  const hydratedDraftOwnerRef = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    composerMountedRef.current = true;
    return () => { composerMountedRef.current = false; };
  }, []);
  const textRef = useRef(text);
  textRef.current = text;
  const editorDocumentRef = useRef(editorDocument);
  editorDocumentRef.current = editorDocument;
  const editorRevisionRef = useRef(0);
  const hydratedDraftRevisionRef = useRef(0);

  const inlineMentionRangesRef = useRef(inlineMentionRanges);
  inlineMentionRangesRef.current = inlineMentionRanges;
  const inlineMentionActivationRef = useRef(inlineMentionActivation);
  inlineMentionActivationRef.current = inlineMentionActivation;
  const commandActivationRef = useRef(commandActivation);
  commandActivationRef.current = commandActivation;
  const composerIsComposingRef = useRef(false);
  const queueActionsRef = useRef<QueueStripActions>(null);
  const suppressedInlineMentionFromRef = useRef<number | undefined>(undefined);
  const suppressedCommandFromRef = useRef<number | undefined>(undefined);
  const lastComposerCaretRef = useRef<number | undefined>(undefined);
  const historyDraftRef = useRef<{ readonly text: string; readonly mentions: readonly ComposerMentionDraft[]; readonly inlineMentionRanges: readonly ComposerInlineMentionRange[]; readonly editorDocument: JSONContent } | undefined>(undefined);
  const hydratedHistoryDraftRef = useRef<string | undefined>(undefined);
  const appliedEditorEffectRef = useRef<string | undefined>(undefined);
  const appliedMessageMentionInsertionRef = useRef<number | undefined>(undefined);
  const appliedSelectionQuoteInsertionRef = useRef<number | undefined>(undefined);
  const appliedAttachmentInsertionRef = useRef<number | undefined>(undefined);
  const appliedObjectiveDialogHandoffRef = useRef<string | undefined>(undefined);
  const restoringObjectiveDialogHandoffRef = useRef<string | undefined>(undefined);
  const objectiveDialogHandoffRef = useRef(objectiveDialogHandoff);
  objectiveDialogHandoffRef.current = objectiveDialogHandoff;
  const appliedRejectedFirstInputRecoveryRef = useRef<number | undefined>(undefined);
  const restoredObjectiveDialogHandoffRecoveryRef = useRef<{ readonly eventId: number; readonly requestId: string } | undefined>(undefined);
  const promptRecommendationRevision = useSyncExternalStore(
    promptRecommendationStore.subscribe,
    promptRecommendationStore.getRevision
  );
  const editorTextUpdate = controller.state.editorTextUpdate;
  const rejectedFirstInputRecovery = controller.state.rejectedFirstInputRecovery;
  const selectionQuotes = useMemo(() => composerDocumentQuotes(editorDocument), [editorDocument]);
  const beforeCheckout = session.worktree?.checkoutPending === true;
  const snapshotInputBlocked = beforeCheckout && (text.trimStart().startsWith("/") || mentions.length > 0);
  const mentionCapability = beforeCheckout ? undefined : backend?.capabilities.get("input.mention");
  const trustedLocalWorkspace = workspace?.trusted === true && workspace.remoteWorkspace === undefined && session.remoteWorkspace === undefined;
  const workspacePathStyle = workspacePathStyleForRoot(workspace?.serverPath);
  const mentionPolicy = useMemo(() => resolveComposerMentionPolicy(mentionCapability, trustedLocalWorkspace), [mentionCapability, trustedLocalWorkspace]);
  const directoryReferencesAllowed = composerDirectoryReferencesAllowed(editorDocument, mentionPolicy.directories, workspace?.id);
  const workspaceMentionsAvailable = mentionPolicy.files || mentionPolicy.directories;
  const pluginScope = useExtensionComposerScope();
  const pluginApproval = usePluginApprovalPending();
  const canMention = workspaceMentionsAvailable || mentionPolicy.resources || mentionPolicy.artifacts || mentionPolicy.sessions
    || !!(!beforeCheckout && pluginScope?.session.id === session.id && pluginScope.entries.some(entry =>
      entry.hostUi.contributions.some(item => item.trigger === "@")));

  useEffect(() => {
    if (!workspaceMentionsAvailable || workspace === undefined) {
      setWorkspaceMentionIndex(undefined);
      return;
    }
    const requestController = new AbortController();
    const workspaceId = workspace.id;
    setWorkspaceMentionIndex((current) => ({
      workspaceId,
      status: "loading",
      paths: current?.workspaceId === workspaceId ? current.paths : [],
      truncated: current?.workspaceId === workspaceId ? current.truncated : false
    }));
    void controllerRef.current.listWorkspaceFiles(workspaceId, requestController.signal).then((index) => {
      if (requestController.signal.aborted) return;
      setWorkspaceMentionIndex({
        workspaceId,
        status: "ready",
        paths: index.paths,
        truncated: index.truncated
      });
    }).catch(() => {
      if (requestController.signal.aborted) return;
      setWorkspaceMentionIndex((current) => ({
        workspaceId,
        status: "error",
        paths: current?.workspaceId === workspaceId ? current.paths : [],
        truncated: current?.workspaceId === workspaceId ? current.truncated : false,
        error: t("composer.mentionLoadFailed")
      }));
    });
    return () => requestController.abort();
  }, [t, workspace?.id, workspace?.revision, workspaceMentionReload, workspaceMentionsAvailable]);

  const modelAccess = modelSourceAccess(backend, session.model, session.model, controller.state.snapshot.providers);
  const selectedSource = session.model?.source;
  const pairedCodexReconnect = session.pairedCodexReconnect === true && !guest && !readOnly && !partnerPresentation
    && controller.state.connectionState === "connected" && !session.archived && !session.remoteWorkspace && !workspace?.remoteWorkspace
    && session.backendId === backend?.id && session.model?.backendId === session.backendId
    && selectedSource?.kind === "device" && selectedSource.nativeAdapterKind === "codex" && !selectedSource.grouped
    && modelAccess.reason === "sourceDisconnected" && modelAccess.authentication === undefined;
  const modelRouteUnavailable = !modelAccess.available && !pairedCodexReconnect;
  const queueDispositions = useMemo(() => advertisedQueueDeliveryModes(backend), [backend]);
  const supportedModes = useMemo(
    () => modelRouteUnavailable ? [] : deliveryModesFor(session, queueDispositions).filter(mode => !pairedCodexReconnect || mode !== "steer"),
    [modelRouteUnavailable, pairedCodexReconnect, queueDispositions, session]
  );
  const followUpDefault = controller.state.preferences.composerFollowUpBehavior ?? "queue";
  const deliveryMode = preferredComposerDeliveryMode(supportedModes, followUpDefault, draftDeliveryMode) ?? "prompt";
  const taskModel = session.model;
  const subscriptionProvider = !guest && !readOnly && controller.state.connectionState === "connected"
    && typeof controller.refreshProviderAccountUsage === "function"
    && session.remoteWorkspace === undefined && workspace?.remoteWorkspace === undefined
    && taskModel !== undefined && taskModel.backendId === session.backendId
    && (taskModel.source === undefined || taskModel.source.kind === "local")
    ? controller.state.snapshot.providers.find(runtime => runtime.backendId === taskModel.backendId
      && runtime.id === taskModel.providerId && runtime.authenticationState === "authenticated"
      && (runtime.kind === "subscription" || runtime.kind === "oauth")
      && runtime.capabilities.has(capabilityNames.providerAccountUsage))
    : undefined;
  const visionBridgeRouted = controller.state.snapshot.settings.visionBridge.enabled && session.model !== undefined &&
    controller.state.snapshot.settings.visionBridge.targetModels.some((target) =>
      target.backendId === session.backendId && target.providerId === session.model?.providerId && target.modelId === session.model.modelId);
  const attachmentPolicy = useMemo(
    () => resolveComposerAttachmentPolicy(backend, session.model?.supportsImages === true || visionBridgeRouted),
    [backend, session.model?.supportsImages, visionBridgeRouted]
  );
  const bashCapable = !beforeCheckout && backend?.capabilities.get("runtime.user_shell")?.supported === true;
  const sessionResetSupported = backend?.capabilities.get("session.reset")?.supported === true;
  const reviewSupported = backend?.capabilities.get("review.isolated")?.supported === true;
  const learningTargetMatches = controller.state.snapshot.targets.filter((target) => target.id === session.targetId
    && target.backendId === session.backendId
    && !target.archived
    && target.error === undefined);
  const learnSupported = !guest && !readOnly
    && controller.state.connectionState === "connected"
    && !session.archived
    && session.state !== "closed"
    && backend?.id === session.backendId
    && backend.health !== "unavailable"
    && learningTargetMatches.length === 1
    && resourceKindsForBackend(backend).includes("skill");
  const goalSupported = !readOnly
    && controller.state.connectionState === "connected"
    && !session.archived
    && session.state !== "closed"
    && backend?.id === session.backendId
    && backend.health !== "unavailable"
    && backend.capabilities.get("input.text")?.supported === true
    && onOpenObjective !== undefined;
  const commandOptions = {
    resourceMentionSupported: mentionPolicy.resources && !readOnly && !session.archived
      && session.state !== "closed" && controller.state.connectionState === "connected",
    helpSupported: !guest,
    personalDevelopmentSupported: !guest && !readOnly && !session.archived && session.remoteWorkspace === undefined
      && controller.state.activeProfile?.managedLocal === true
      && typeof window !== "undefined" && window.jokoDesktop?.capabilities.includes("development.personal") === true,
    learnSupported,
    goalSupported,
    jumpSessionSupported: !guest,
    userShellSupported: bashCapable,
    sessionResetSupported,
    reviewSupported
  } as const;
  const { items: availableCommandItems, owners: commandOwners } = useMemo(() => taskExtensionCommands(
    beforeCheckout ? [] : composerCommandItems(commands, commandOptions), commands, controller.state.snapshot.extensions, session
  ), [beforeCheckout, commands, controller.state.snapshot.extensions, session.id, session.generation, commandOptions.resourceMentionSupported,
    commandOptions.helpSupported, commandOptions.personalDevelopmentSupported, learnSupported, goalSupported, commandOptions.jumpSessionSupported,
    bashCapable, sessionResetSupported, reviewSupported]);
  const directoryAccess = extraDirectoryAccessChoices(backend);
  const extraDirectoriesSupported = !beforeCheckout && directoryAccess.length > 0 && workspace !== undefined;
  const selectableExtraDirectories = extraDirectories.filter(directory => directory.workspaceId === workspace?.id
    && directory.trusted && directoryAccess.includes(directory.access));
  const shellDraft = resolveUserShellDraft(text, bashMode, bashExcluded);
  const effectiveBashMode = shellDraft !== null && browserComments.length === 0;
  const bashPermitted = bashCapable;
  const turnRunning = session.state === "running" || session.state === "waiting" || session.state === "retrying";
  const canStop = turnRunning && session.activeRunId !== undefined && onStop !== undefined;

  const sendShortcut = controller.state.preferences.composerSendShortcut;
  const composerPlatform = currentComposerPlatform();
  const enterOptions = { platform: composerPlatform, turnRunning, followUpBehavior: deliveryMode === "steer" ? "steer" : "queue",
    alternateOnModifier: supportedModes.includes("followUp") && supportedModes.includes("steer") } as const;

  const resetHistoryNavigation = (): void => {
    setHistoryIndex(-1);
    historyDraftRef.current = undefined;
    hydratedHistoryDraftRef.current = undefined;
  };

  const closePalette = (restoreFocus = false): void => {
    inlineMentionActivationRef.current = undefined;
    setInlineMentionActivation(undefined);
    commandActivationRef.current = undefined;
    setCommandActivation(undefined);
    setPalette(undefined);
    if (restoreFocus) requestComposerFrame(() => richEditorRef.current?.focus());
  };

  const replaceInlineMentionRanges = (next: readonly ComposerInlineMentionRange[]): void => {
    inlineMentionRangesRef.current = next;
    setInlineMentionRanges(next);
  };

  const closeInlineMention = (restoreFocus: boolean, suppressTyped: boolean): void => {
    const activation = inlineMentionActivationRef.current;
    if (suppressTyped && activation?.source === "typed") suppressedInlineMentionFromRef.current = activation.from;
    closePalette(restoreFocus);
  };

  const closeTypedCommand = (restoreFocus: boolean, suppressTyped: boolean): void => {
    const activation = commandActivationRef.current;
    if (suppressTyped && activation !== undefined) suppressedCommandFromRef.current = activation.from;
    closePalette(restoreFocus);
  };

  const retireTypedInlineMention = (): void => {
    if (inlineMentionActivationRef.current?.source !== "typed") return;
    inlineMentionActivationRef.current = undefined;
    setInlineMentionActivation(undefined);
    setPalette((current) => current === "mention" ? undefined : current);
  };

  const retireTypedCommand = (): void => {
    const wasTyped = commandActivationRef.current !== undefined;
    commandActivationRef.current = undefined;
    setCommandActivation(undefined);
    if (wasTyped) setPalette((current) => current === "commands" ? undefined : current);
  };

  const activateTypedCommand = (nextText: string, caret: number, isComposing: boolean, isBash: boolean): boolean => {
    const activation = beforeCheckout ? undefined : detectComposerCommandActivation(nextText, caret, { isComposing, bashMode: isBash });
    if (activation !== undefined && inlineMentionRangesRef.current.some(range =>
      range.from === activation.from && range.to === activation.to
      && mentionsRef.current.some(mention => mention.id === range.mentionId && mention.kind === "resource"))) {
      retireTypedCommand();
      return false;
    }
    if (activation === undefined) {
      suppressedCommandFromRef.current = undefined;
      retireTypedCommand();
      return false;
    }
    if (suppressedCommandFromRef.current === activation.from) {
      retireTypedCommand();
      return false;
    }
    suppressedCommandFromRef.current = undefined;
    const previous = commandActivationRef.current;
    if (
      previous?.from !== activation.from
      || previous.to !== activation.to
      || previous.query !== activation.query
    ) {
      commandActivationRef.current = activation;
      setCommandActivation(activation);
      setCommandActiveIndex(0);
    }
    setPalette("commands");
    return true;
  };

  useEffect(() => {
    if (!canMention && palette === "mention") {
      inlineMentionActivationRef.current = undefined;
      setInlineMentionActivation(undefined);
      setPalette(undefined);
    }
  }, [canMention, palette]);

  const voiceDictionaryOwnerKey = JSON.stringify([controller.state.activeProfile?.serverId, controller.state.activeProfile?.id,
    sourceKey, session.id, String(session.generation)]);
  // A read can be replaced while the same task is still on screen.
  const draftRead = useMemo(() => ({}), [controller.readDraftSnapshot, operationGuard, voiceDictionaryOwnerKey]);
  const hydratedSession = settledDraftRead === draftRead ? session.id : undefined;
  const currentDraftOwnerRef = useRef({ key: voiceDictionaryOwnerKey, serverId: controller.state.activeProfile?.serverId, sessionId: session.id });
  currentDraftOwnerRef.current = { key: voiceDictionaryOwnerKey, serverId: controller.state.activeProfile?.serverId, sessionId: session.id };
  const queuePendingDraftSave = (pending: PendingComposerDraftSave): void => {
    if (pending.queued || !pending.guard.draftUnchanged(pending.token)) return;
    pending.queued = true;
    void enqueueDraftSave(draftSaveChainRef, { current: pending.controller }, pending.sessionId, pending.draft, (error) => {
      if (pending.guard.draftUnchanged(pending.token)) rememberFailedComposerDraftSave(pending, error);
    }, undefined, pending.paired).then(() => {
      if (pendingDraftSaveRef.current === pending) pendingDraftSaveRef.current = undefined;
      if (draftSaveSurfaceRef.current !== pending.surface || !pending.guard.ownsActivation(pending.token) || !pending.guard.draftUnchanged(pending.token)) return;
      setSaved(true);
      if (savedDraftTimerRef.current !== undefined) pending.ownerDocument.defaultView?.clearTimeout(savedDraftTimerRef.current);
      savedDraftTimerRef.current = pending.ownerDocument.defaultView?.setTimeout(() => {
        savedDraftTimerRef.current = undefined;
        if (draftSaveSurfaceRef.current === pending.surface && pending.guard.ownsActivation(pending.token)) setSaved(false);
      }, 1200);
    }).catch((error: unknown) => {
      pending.queued = false;
      if (draftSaveSurfaceRef.current === pending.surface && pending.guard.ownsActivation(pending.token) && pending.guard.draftUnchanged(pending.token)) setAttachmentError(messageOf(error));
    });
  };
  const flushPendingDraftSave = (ownerKey: string): void => {
    const pending = pendingDraftSaveRef.current;
    if (pending?.ownerKey === ownerKey) queuePendingDraftSave(pending);
  };
  const voiceDictionaryLearning = useVoiceDictionaryLearning({
    controller, ownerKey: voiceDictionaryOwnerKey,
    enabled: !readOnly && controller.state.snapshot.settings.voiceInput.refinementEnabled
  });
  const clearVoiceDictionaryEdit = voiceDictionaryLearning.clear;
  const observeVoiceDictionaryEdit = voiceDictionaryLearning.observe;
  const voice = useDraftVoiceInput({
    controller, ownerKey: voiceDictionaryOwnerKey, root: voiceRoot,
    enabled: !readOnly && !effectiveBashMode && submissionKind === undefined && hydratedSession === session.id, t,
    focus: () => {
      richEditorRef.current?.focus();
      const root = voiceRoot?.querySelector<HTMLElement>(".composer-rich-editor__content") ?? null;
      if (voiceCaretRef.current !== undefined) setComposerCaretTextOffset(root, root?.ownerDocument.getSelection() ?? null, voiceCaretRef.current);
    },
    capture: () => {
      clearVoiceDictionaryEdit(); closePalette(); setAttachmentError(undefined);
      const root = voiceRoot?.querySelector<HTMLElement>(".composer-rich-editor__content") ?? null;
      const fence = createVoiceDraftFence({
        sessionId: session.id, revision: editorRevisionRef.current, text: textRef.current,
        selection: composerSelectionTextRange(root, root?.ownerDocument.getSelection() ?? null)
      });
      return (transcript, rawTranscriptText) => {
        const applied = applyVoiceDraftResult({ fence, sessionId: session.id, revision: editorRevisionRef.current,
          document: editorDocumentRef.current, text: textRef.current, transcript });
        if (!applied.applied) return undefined;
        markDraftEdited(session.id); editorRevisionRef.current += 1;
        const ranges = remapComposerInlineMentionReplacement(inlineMentionRangesRef.current, fence.from, fence.to, applied.caret - fence.from);
        editorDocumentRef.current = applied.document; textRef.current = applied.text;
        setEditorDocument(applied.document); setText(applied.text); replaceInlineMentionRanges(ranges);
        if (applied.text.trim() !== "") updateVoiceDictation(true);
        const nextMentions = composerMentionsFromRanges(mentionsRef.current, ranges);
        mentionsRef.current = nextMentions; setMentions(nextMentions);
        voiceCaretRef.current = applied.caret;
        voiceDictionaryLearning.track(createVoiceInsertedEditTracker({ fence, insertedText: transcript,
          ...(rawTranscriptText === undefined ? {} : { rawTranscriptText }) }), voiceDictionaryOwnerKey);
        resetHistoryNavigation();
        return applied;
      };
    }
  });
  const voiceUpdate = voice.update;
  const voiceActive = voice.active;
  const enterBehavior = (doc: JSONContent) => sendShortcut === "smart" ? {
    ...enterOptions, multiline: multilineComposerDocument(doc, voiceActive ? voiceUpdate?.session?.result?.text ?? voiceUpdate?.session?.draft?.text : "")
  } : enterOptions;
  useEffect(() => {
    if (readOnly || effectiveBashMode || hydratedSession !== session.id || submissionKind !== undefined || turnRunning
      || controller.state.connectionState !== "connected" || backend?.capabilities.get("session.prewarm")?.supported !== true
      || !controller.prewarmSession || !voiceActive && (prewarmInputOwner !== draftPrewarmOwner || text.trim() === "" && attachments.length === 0 && browserComments.length === 0)) return;
    const request = new AbortController(), api = controller.prewarmSession, sessionId = session.id, draftId = session.provisionalDraftId;
    const generation = session.generation;
    const timer = window.setTimeout(() => { void api(sessionId, draftId, request.signal, generation).catch(() => undefined); }, 350);
    return () => { window.clearTimeout(timer); request.abort(); };
  }, [readOnly, effectiveBashMode, hydratedSession, session.id, session.generation, session.provisionalDraftId, submissionKind, turnRunning,
    controller.state.connectionState, controller.prewarmSession, backend?.capabilities, prewarmInputOwner, draftPrewarmOwner, text, attachments.length, browserComments.length, voiceActive]);
  const editorBusy = readOnly || hydratedSession === undefined
    || (partnerConversation !== undefined && !partnerConversation.confirmed && !offlineOrdinaryTask) || submissionKind !== undefined || voiceActive;
  const pluginActivation = palette === "commands" && commandActivation
    ? { ...commandActivation, trigger: "/" as const }
    : palette === "mention" && inlineMentionActivation?.source === "typed"
      ? { ...inlineMentionActivation, trigger: "@" as const } : undefined;
  const pluginComposer = useExtensionComposer(session.id, !editorBusy && !effectiveBashMode && !beforeCheckout && hydratedSession === session.id,
    pluginActivation);
  const composerLocked = editorBusy || pluginComposer.handlingFiles || pluginApproval;
  const composerEditorLocked = readOnly || hydratedSession === undefined || (submissionKind !== undefined && submissionKind !== "send")
    || voiceActive || pluginComposer.handlingFiles || pluginApproval;
  const cancelVoiceInput = voice.cancel;
  const stopVoiceInput = (): void => { void voice.finish(); };
  const retryVoiceInput = (): void => { voice.start(); };
  const useRetainedVoiceTranscript = voice.useTranscript;
  useGamepadVoiceInput(voiceRoot, voice.scope, {
    enabled: voice.supported && !pluginApproval && !readOnly && submissionKind === undefined && !effectiveBashMode && hydratedSession === session.id,
    isActive: voice.isActive, getCaptureIdentity: voice.getCaptureIdentity, start: voice.start, finish: voice.finish, cancel: voice.cancel
  });
  const sendRouteKey = JSON.stringify([session.backendId, session.targetId, session.model?.providerId, session.model?.modelId, session.effort, session.fastMode]);
  const sendOwner = useMemo(() => ({}), [voiceDictionaryOwnerKey, controller.getArtifactUrl, controller.state.snapshot.generation, controller.state.connectionGeneration, session.generation, sendRouteKey]);
  const [rebalanceConfirmation, setRebalanceConfirmation] = useState<{ readonly owner: object; readonly suggestion: ProviderGroupRebalanceView; readonly remember: boolean;
    readonly finish: (choice: "switch" | "stay" | "cancel", remember?: boolean) => void }>();
  const applicationCommandFlightRef = useRef<{ readonly owner: object; readonly controller: AbortController } | undefined>(undefined);
  useLayoutEffect(() => () => {
    const flight = applicationCommandFlightRef.current;
    if (flight?.owner === sendOwner) {
      flight.controller.abort();
      applicationCommandFlightRef.current = undefined;
    }
  }, [sendOwner]);
  const gamepadSkillFlight = useRef<{ readonly owner: object } | undefined>(undefined);
  const gamepadSkillState = useRef({ owner: sendOwner, locked: composerLocked || beforeCheckout, bashMode: effectiveBashMode, connected: controller.state.connectionState === "connected", serverId: controller.state.activeProfile?.serverId, resources });
  gamepadSkillState.current = { owner: sendOwner, locked: composerLocked || beforeCheckout, bashMode: effectiveBashMode, connected: controller.state.connectionState === "connected", serverId: controller.state.activeProfile?.serverId, resources };
  useLayoutEffect(() => { setGamepadSkillError(undefined); }, [sendOwner]);
  const sendEpochRef = useRef<object | undefined>(undefined);
  useLayoutEffect(() => {
    const ownerWindow = voiceRoot?.ownerDocument.defaultView;
    const activate = (): void => { sendEpochRef.current = {}; };
    const retire = (): void => { sendEpochRef.current = undefined; };
    activate();
    ownerWindow?.addEventListener("pagehide", retire); ownerWindow?.addEventListener("pageshow", activate);
    return () => { retire(); ownerWindow?.removeEventListener("pagehide", retire); ownerWindow?.removeEventListener("pageshow", activate); };
  }, [voiceDictionaryOwnerKey, controller.getArtifactUrl, voiceRoot]);
  useLayoutEffect(() => () => attachmentPicker.retire(), [attachmentPicker, sendOwner]);
  const sendStateRef = useRef({ owner: sendOwner, readOnly, connected: controller.state.connectionState === "connected", learnSupported, goalSupported, supportedModes, attachmentPolicy, mentionPolicy, resources, route: sendRouteKey, workspaceId: workspace?.id });
  sendStateRef.current = { owner: sendOwner, readOnly, connected: controller.state.connectionState === "connected", learnSupported, goalSupported, supportedModes, attachmentPolicy, mentionPolicy, resources, route: sendRouteKey, workspaceId: workspace?.id };
  const resourceCommandStateRef = useRef({ owner: sendOwner, commands, locked: composerLocked || beforeCheckout, bashMode: effectiveBashMode });
  resourceCommandStateRef.current = { owner: sendOwner, commands, locked: composerLocked || beforeCheckout, bashMode: effectiveBashMode };
  const resourceCommandFlightRef = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(() => () => {
    resourceCommandFlightRef.current?.abort();
    resourceCommandFlightRef.current = undefined;
    setResourceCommandPending(false);
  }, [sendOwner]);
  const voiceSendFlight = useRef<object | undefined>(undefined);
  const partnerReplyQuote = partnerConversation?.replyQuote;
  const partnerTodoQuote = partnerConversation?.todoQuote;
  const partnerReplyQuoteRef = useRef(partnerReplyQuote);
  partnerReplyQuoteRef.current = partnerReplyQuote;
  const partnerTodoQuoteRef = useRef(partnerTodoQuote);
  partnerTodoQuoteRef.current = partnerTodoQuote;
  const pairedInput = useMemo<ComposerDraft>(() => ({
    text, editorDocument, attachments, browserComments, mentions, inlineMentionRanges, extraDirectoryIds,
    ...(voiceDictation && text.trim() !== "" ? { voiceDictation: true } : {}),
    ...(partnerReplyQuote ? { replyQuote: partnerReplyQuote } : {}),
    ...(partnerTodoQuote ? { todoQuote: { partnerId: partnerTodoQuote.partnerId, todoId: partnerTodoQuote.todoId, revision: partnerTodoQuote.revision, title: partnerTodoQuote.title } } : {}),
    deliveryMode: draftDeliveryMode ?? deliveryMode, builtinSkillIntent: builtinSkillIntentForText(text, builtinSkillIntentRef.current)
  }), [text, voiceDictation, editorDocument, attachments, browserComments, mentions, inlineMentionRanges, extraDirectoryIds, partnerReplyQuote, partnerTodoQuote, deliveryMode, draftDeliveryMode]);
  const [pairedNotice, setPairedNotice] = useState<DraftNotice>();
  const pairedLabels = draftLabels(controller.state.effectiveLocale);
  const partnerDraftEligible = !partnerPresentation || partnerConversation?.editable === true;
  const pairedReady = session.composerDraftSync === true && !guest && partnerDraftEligible && !composerLocked
    && !effectiveBashMode && controller.state.connectionState === "connected" && !rewindDraftContinuation;
  useLayoutEffect(() => {
    setPairedNotice(undefined);
    const open = controller.openPairedDraft;
    if (!pairedReady || !open || hydratedDraftOwnerRef.current !== voiceDictionaryOwnerKey) return;
    const token = operationGuard.capture(session.id), epoch = sendEpochRef.current;
    const current = () => composerMountedRef.current && sendEpochRef.current === epoch && epoch !== undefined
      && hydratedDraftOwnerRef.current === voiceDictionaryOwnerKey && operationGuardRef.current === operationGuard
      && operationGuard.ownsActivation(token) && operationGuard.draftUnchanged(token) && !operationGuard.activeSubmission(session.id)
      && !composerIsComposingRef.current && editorDocumentRef.current === pairedInput.editorDocument && attachmentsRef.current === pairedInput.attachments
      && partnerReplyQuoteRef.current === partnerReplyQuote && partnerTodoQuoteRef.current === partnerTodoQuote;
    const local = async () => {
      flushPendingDraftSave(voiceDictionaryOwnerKey);
      await draftSaveChainRef.current;
      const snap = await controller.readDraftSnapshot(session.id);
      if (!current() || (snap.draft ? !sameObjectiveInvocationDraft(snap.draft, pairedInput) : !composerDraftIsEmpty(pairedInput))) {
        throw new Error("The local editor changed.");
      }
      return snap;
    };
    return followPairedDraft({ sessionId: session.id, open: signal => open(session.id, session.generation, signal),
      current, digest: draftDigest, notify: setPairedNotice,
      encode: async signal => { await local(); return encodeWebDraft(pairedInput, signal); },
      install: async (body, signal) => {
        const snap = await local(), next = decodeWebDraft(body, pairedInput.deliveryMode, attachmentPolicy);
        checkPairedDraftRoundTrip(body, await encodeWebDraft(next, signal));
        signal.throwIfAborted();
        if (!current()) return false;
        const rev = await controller.saveDraftIfRevision(session.id, next, snap.revision);
        if (rev === undefined || signal.aborted || !current() || !operationGuard.consumeUnchangedDraft(token)) return false;
        pendingDraftSaveRef.current = undefined;
        hydratedDraftRevisionRef.current = rev;
        editorRevisionRef.current++;
        resetHistoryNavigation();
        closePalette();
        const document = next.editorDocument!, files = next.attachments.map(withAttachmentPreview);
        revokeAttachments(attachmentsRef.current);
        attachmentsRef.current = files; editorDocumentRef.current = document; textRef.current = next.text;
        setAttachments(files); setEditorDocument(document); setText(next.text);
        updateVoiceDictation(next.voiceDictation === true && next.text.trim() !== "");
        setMentions(next.mentions); replaceInlineMentionRanges(next.inlineMentionRanges ?? []);
        partnerConversationRef.current?.setReplyQuote?.(next.replyQuote);
        partnerConversationRef.current?.setTodoQuote?.(next.todoQuote);
        onDraftMutation?.();
        return true;
      }
    });
  }, [pairedReady, pairedInput, partnerReplyQuote, partnerTodoQuote, attachmentPolicy, controller.openPairedDraft, controller.readDraftSnapshot,
    controller.saveDraftIfRevision, voiceRoot, operationGuard, voiceDictionaryOwnerKey, session.id, session.generation, controller.state.connectionGeneration]);

  const sendDraftRef = useRef<(mode?: DeliveryMode, completedDocument?: JSONContent) => void>(() => undefined);
  const canFinishVoiceSend = !snapshotInputBlocked && !readOnly && controller.state.connectionState === "connected" && submissionKind === undefined && !effectiveBashMode && !modelRouteUnavailable && supportedModes.includes(deliveryMode)
    && attachmentsAllowed([...attachments, ...browserComments.map(item => item.screenshot)], attachmentPolicy)
    && directoryReferencesAllowed && composerMentionsAllowed(composerMentionsFromRanges(mentions, inlineMentionRanges), mentionPolicy, resources);
  const finishVoiceAndSend = (event?: KeyboardEvent): void => {
    if (!canFinishVoiceSend || voiceSendFlight.current !== undefined) return;
    const intent = event === undefined ? null : resolveComposerEnterIntent(event, sendShortcut, enterBehavior(editorDocumentRef.current));
    const mode = intent === "steer" ? "steer" : intent === "queue" ? queueDeliveryMode(turnRunning, supportedModes) : deliveryMode;
    const flight = {}; voiceSendFlight.current = flight;
    const owner = sendOwner; const route = sendRouteKey;
    void voice.finish().then((result) => {
      if (voiceSendFlight.current !== flight || result.kind !== "applied" || !result.isCurrent() || sendStateRef.current.owner !== owner || sendStateRef.current.route !== route) return;
      clearVoiceDictionaryEdit();
      sendDraftRef.current(mode, result.value.document);
    }).finally(() => { if (voiceSendFlight.current === flight) voiceSendFlight.current = undefined; });
  };
  useLayoutEffect(() => () => { voiceSendFlight.current = undefined; }, [sendOwner]);
  const heldVoice = useHeldVoiceInput({
    scope: voice.scope, root: voiceRoot, sendTarget: voiceSendTarget, canSend: canFinishVoiceSend,
    enabled: voice.supported && !pluginApproval && !readOnly && submissionKind === undefined && !effectiveBashMode && hydratedSession === session.id,
    phase: voice.phase, shortcut: voice.preferences.shortcut,
    nativeShortcut: window.jokoDesktop?.capabilities.includes("voice.globalDictation") === true,
    isActive: voice.isActive, start: voice.start, finish: voice.finish, cancel: voice.cancel, onSend: finishVoiceAndSend,
    isSendKey: (event) => {
      if (palette !== undefined) return false;
      const intent = resolveComposerEnterIntent(event, sendShortcut, enterBehavior(editorDocumentRef.current));
      return intent === "queue" || intent === "steer";
    }
  });

  // Between pointerdown and the first move Chromium exposes a collapsed
  // range and neutral document focus. A late draft must not steal that caret.
  useLayoutEffect(() => {
    const doc = composerStackRef.current?.ownerDocument;
    if (!doc || !autoFocus) return;
    const start = (event: PointerEvent) => {
      if (event.button !== 0) return;
      const target = event.target as Element | null;
      replyDragRef.current = target?.closest?.("[data-selection-quote-body]") ? event.pointerId : undefined;
    };
    const reset = () => { replyDragRef.current = undefined; };
    const end = (event: PointerEvent) => { if (event.pointerId === replyDragRef.current) reset(); };
    doc.addEventListener("pointerdown", start, true);
    doc.addEventListener("pointerup", end, true);
    doc.addEventListener("pointercancel", end, true);
    doc.defaultView?.addEventListener("blur", reset);
    return () => {
      reset();
      doc.removeEventListener("pointerdown", start, true);
      doc.removeEventListener("pointerup", end, true);
      doc.removeEventListener("pointercancel", end, true);
      doc.defaultView?.removeEventListener("blur", reset);
    };
  }, [autoFocus, session.id]);

  useLayoutEffect(() => {
    let cancelled = false;
    focusAnchorRef.current = composerStackRef.current?.ownerDocument.activeElement ?? null;
    const guard = operationGuardRef.current;
    const owner = guard.capture(session.id);
    const ownsDraftRead = () => !cancelled && operationGuardRef.current === guard && guard.ownsActivation(owner);
    editorRevisionRef.current += 1;
    clearVoiceDictionaryEdit();
    hydratedDraftOwnerRef.current = undefined;
    hydratedDraftRevisionRef.current = 0;
    textRef.current = "";
    setText("");
    updateVoiceDictation(false);
    setEditorDocument(emptyComposerDocument());
    setDeliveryMode(undefined);
    setMentions([]);
    replaceInlineMentionRanges([]);
    setExtraDirectoryIds(undefined);
    setBashMode(false);
    setSubmissionKind(guard.activeSubmission(session.id));
    setAttachmentError(undefined);
    setSaved(false);
    setPalette(undefined);
    inlineMentionActivationRef.current = undefined;
    setInlineMentionActivation(undefined);
    commandActivationRef.current = undefined;
    setCommandActivation(undefined);
    setCommandActiveIndex(0);
    composerIsComposingRef.current = false;
    suppressedInlineMentionFromRef.current = undefined;
    suppressedCommandFromRef.current = undefined;
    setHistoryIndex(-1);
    historyDraftRef.current = undefined;
    hydratedHistoryDraftRef.current = undefined;
    setAttachments((current) => { revokeAttachments(current); return []; });
    setBrowserComments((current) => { revokeBrowserCommentPreviews(current); return []; });
    const sourceController = controllerRef.current;
    const sourceDocument = composerStackRef.current?.ownerDocument;
    void pendingComposerDraftSave(sourceController.state.activeProfile?.serverId, sourceController.state.activeProfile?.id, session.id)
      .then(async () => {
        const failed = sourceDocument === undefined ? undefined : failedComposerDraftSave(sourceController.state.activeProfile?.serverId, sourceController.state.activeProfile?.id, session.id, voiceDictionaryOwnerKey, sourceDocument);
        try {
          const stored = await sourceController.readDraftSnapshot(session.id);
          return { draft: failed?.draft ?? stored.draft, revision: stored.revision, failure: failed?.error };
        } catch (error) {
          if (failed === undefined) throw error;
          return { draft: failed.draft, revision: 0, failure: error };
        }
      }).then(({ draft, revision, failure }) => {
      if (!ownsDraftRead()) return;
      hydratedDraftRevisionRef.current = revision;
      if (guard.draftUnchanged(owner)) {
        const restoredDocument = normalizeComposerDocument(draft?.editorDocument, draft?.text ?? "");
        const restoredText = composerDocumentPlainText(restoredDocument);
        const restoredMentions = draft?.mentions ?? [];
        builtinSkillIntentRef.current = draft?.builtinSkillIntent;
        setEditorDocument(restoredDocument);
        textRef.current = restoredText;
        setText(restoredText);
        updateVoiceDictation(draft?.voiceDictation === true && restoredText.trim() !== "");
        setMentions(restoredMentions);
        replaceInlineMentionRanges(restoreComposerInlineMentionRanges(restoredText, restoredMentions, draft?.inlineMentionRanges));
        setExtraDirectoryIds(draft?.extraDirectoryIds === undefined
          ? undefined
          : draft.extraDirectoryIds.filter((id) => selectableExtraDirectories.some((directory) => directory.id === id)));
        setAttachments((draft?.attachments ?? []).map(withAttachmentPreview));
        setBrowserComments((draft?.browserComments ?? []).map(withBrowserCommentPreview));
        setDeliveryMode(draft?.deliveryMode);
        if (draft?.replyQuote !== undefined && partnerConversationRef.current?.replyQuote === undefined) {
          partnerConversationRef.current?.setReplyQuote?.(draft.replyQuote);
        }
        if (draft?.todoQuote !== undefined && partnerConversationRef.current?.todoQuote === undefined) {
          partnerConversationRef.current?.setTodoQuote?.(draft.todoQuote);
        }
      }
      if (failure !== undefined) setAttachmentError(messageOf(failure));
      hydratedDraftOwnerRef.current = voiceDictionaryOwnerKey;
      setSettledDraftRead(draftRead);
    }).catch((error: unknown) => {
      if (ownsDraftRead()) {
        setSettledDraftRead(draftRead);
        setAttachmentError(messageOf(error));
      }
    });
    return () => { cancelled = true; };
  }, [draftRead, session.id]); // Delivery capability updates are reconciled without re-reading storage.

  useEffect(() => {
    const container = composerStackRef.current;
    const ownerWindow = container?.ownerDocument.defaultView;
    if (!container || !ownerWindow) return;
    const canFocus = () => {
      if (composerStackRef.current !== container || !container.isConnected) return false;
      const { ownerDocument } = container;
      const { activeElement } = ownerDocument;
      // Selecting a non-editable reply can leave focus on the document body.
      return shouldAutoFocusComposer({
        enabled: autoFocus,
        readOnly,
        hydrated: hydratedSession === session.id,
        hasSelection: replyDragRef.current !== undefined || ownerDocument.getSelection()?.isCollapsed === false,
        activeElementIsNeutral: activeElement === null
          || activeElement === ownerDocument.body
          || activeElement === ownerDocument.documentElement,
        activeElementMatchesAnchor: activeElement !== null && activeElement === focusAnchorRef.current,
        activeElementInsideComposer: activeElement !== null && container.contains(activeElement)
      });
    };
    if (!canFocus()) return;
    const frame = ownerWindow.requestAnimationFrame(() => {
      if (!canFocus()) return;
      // Keep the final focus decision and the DOM focus in this frame.
      richEditorRef.current?.focus("end", { immediate: true });
    });
    return () => ownerWindow.cancelAnimationFrame(frame);
  }, [autoFocus, hydratedSession, readOnly, session.id]);

  useEffect(() => {
    if (focusRequest === undefined || readOnly || hydratedSession !== session.id) return;
    const ownerWindow = composerStackRef.current?.ownerDocument.defaultView;
    if (ownerWindow === null || ownerWindow === undefined) return;
    const frame = ownerWindow.requestAnimationFrame(() => {
      if (focusRequest()) richEditorRef.current?.focus("end", { immediate: true });
    });
    return () => ownerWindow.cancelAnimationFrame(frame);
  }, [focusRequest, hydratedSession, readOnly, session.id]);

  useEffect(() => {
    if (readOnly
      || hydratedSession !== session.id
      || submissionKind !== undefined
      || rejectedFirstInputRecovery === undefined
      || rejectedFirstInputRecovery.sessionId !== session.id
      || appliedRejectedFirstInputRecoveryRef.current === rejectedFirstInputRecovery.eventId) return;
    appliedRejectedFirstInputRecoveryRef.current = rejectedFirstInputRecovery.eventId;
    if (hydratedDraftRevisionRef.current >= rejectedFirstInputRecovery.revision) return;
    const current: ComposerDraft = {
      text: textRef.current,
      builtinSkillIntent: builtinSkillIntentRef.current,
      editorDocument: editorDocumentRef.current,
      deliveryMode,
      mentions: mentionsRef.current,
      inlineMentionRanges: inlineMentionRangesRef.current,
      attachments: attachmentsRef.current,
      browserComments: browserCommentsRef.current,
      ...(extraDirectoryIds === undefined ? {} : { extraDirectoryIds })
    };
    const restored = mergeRejectedComposerDraft(rejectedFirstInputRecovery.input, current);
    builtinSkillIntentRef.current = restored.builtinSkillIntent;
    const pendingObjectiveDialogHandoff = objectiveDialogHandoffRef.current;
    if (pendingObjectiveDialogHandoff !== undefined
      && pendingObjectiveDialogHandoff.sessionId === session.id
      && sameObjectiveInvocationDraft(rejectedFirstInputRecovery.input, pendingObjectiveDialogHandoff.expectedDraft)) {
      restoredObjectiveDialogHandoffRecoveryRef.current = {
        eventId: rejectedFirstInputRecovery.eventId,
        requestId: pendingObjectiveDialogHandoff.id
      };
    }
    const restoredDocument = normalizeComposerDocument(restored.editorDocument, restored.text);
    const restoredText = composerDocumentPlainText(restoredDocument);
    markDraftEdited(session.id);
    editorRevisionRef.current += 1;
    hydratedDraftRevisionRef.current = rejectedFirstInputRecovery.revision;
    resetHistoryNavigation();
    closePalette();
    setBashMode(false);
    editorDocumentRef.current = restoredDocument;
    textRef.current = restoredText;
    mentionsRef.current = restored.mentions;
    attachmentsRef.current = restored.attachments;
    browserCommentsRef.current = restored.browserComments ?? [];
    setEditorDocument(restoredDocument);
    setText(restoredText);
    setMentions(restored.mentions);
    replaceInlineMentionRanges(restored.inlineMentionRanges ?? []);
    setExtraDirectoryIds(restored.extraDirectoryIds === undefined
      ? undefined
      : restored.extraDirectoryIds.filter((id) => selectableExtraDirectories.some((directory) => directory.id === id)));
    setDeliveryMode(restored.deliveryMode);
    setAttachmentError(undefined);
    setAttachments((existing) => {
      revokeAttachments(existing);
      return restored.attachments.map(withAttachmentPreview);
    });
    setBrowserComments((existing) => {
      revokeBrowserCommentPreviews(existing);
      return (restored.browserComments ?? []).map(withBrowserCommentPreview);
    });
    requestComposerFrame(() => richEditorRef.current?.focus("end"));
  }, [hydratedSession, readOnly, rejectedFirstInputRecovery, session.id, submissionKind]);

  useEffect(() => {
    if (
      readOnly ||
      hydratedSession !== session.id ||
      editorTextUpdate === undefined ||
      editorTextUpdate.sessionId !== session.id ||
      appliedEditorEffectRef.current === editorTextUpdate.eventId
    ) return;
    appliedEditorEffectRef.current = editorTextUpdate.eventId;
    markDraftEdited(session.id);
    editorRevisionRef.current += 1;
    resetHistoryNavigation();
    closePalette();
    const replaced = appendTextToComposerDocument(composerDocumentKeepingQuotes(editorDocument), editorTextUpdate.text);
    const nextText = composerDocumentPlainText(replaced);
    const nextRanges: readonly ComposerInlineMentionRange[] = [];
    setEditorDocument(replaced);
    textRef.current = nextText;
    setText(nextText);
    replaceInlineMentionRanges(nextRanges);
    setMentions((current) => composerMentionsFromRanges(current, nextRanges));
    requestComposerFrame(() => richEditorRef.current?.focus());
  }, [editorTextUpdate, hydratedSession, readOnly, session.id]);

  useEffect(() => {
    if (
      readOnly ||
      hydratedSession !== session.id ||
      messageMentionInsertion === undefined ||
      messageMentionInsertion.sessionId !== session.id ||
      appliedMessageMentionInsertionRef.current === messageMentionInsertion.id
    ) return;
    appliedMessageMentionInsertionRef.current = messageMentionInsertion.id;
    if (messageMentionInsertion.inline !== undefined) {
      if (richEditorRef.current?.insertRouteReference({ source: "session", attrs: messageMentionInsertion.inline })) {
        closePalette();
        setBashMode(false);
      } else setAttachmentError(t("timeline.referenceUnavailable"));
      return;
    }
    markDraftEdited(session.id);
    editorRevisionRef.current += 1;
    resetHistoryNavigation();
    closePalette();
    setBashMode(false);
    setMentions((current) => upsertComposerMention(current, messageMentionInsertion.mention));
    requestComposerFrame(() => richEditorRef.current?.focus());
  }, [hydratedSession, messageMentionInsertion, readOnly, session.id]);

  useEffect(() => {
    if (
      readOnly
      || selectionQuoteInsertion === undefined
      || selectionQuoteInsertion.sessionId !== session.id
      || hydratedSession !== session.id
      || hydratedDraftOwnerRef.current !== voiceDictionaryOwnerKey
      || appliedSelectionQuoteInsertionRef.current === selectionQuoteInsertion.id
    ) return;
    appliedSelectionQuoteInsertionRef.current = selectionQuoteInsertion.id;
    const quotes = normalizeSelectionQuoteDrafts(selectionQuoteInsertion.quotes);
    if (quotes.length === 0) return;
    markDraftEdited(session.id);
    editorRevisionRef.current += 1;
    resetHistoryNavigation();
    closePalette();
    setBashMode(false);
    const next = quotes.reduce(appendQuoteToComposerDocument, editorDocument);
    const nextText = composerDocumentPlainText(next);
    const nextRanges = remapComposerInlineMentionRanges(textRef.current, nextText, inlineMentionRangesRef.current);
    setEditorDocument(next);
    textRef.current = nextText;
    setText(nextText);
    replaceInlineMentionRanges(nextRanges);
    setMentions((current) => composerMentionsFromRanges(current, nextRanges));
    selectionQuoteInsertion.onApplied?.();
    requestComposerFrame(() => richEditorRef.current?.focus());
  }, [selectionQuoteInsertion, readOnly, hydratedSession, voiceDictionaryOwnerKey, session.id, editorDocument]);

  useImperativeHandle(rewindDraftRef, (): PrepareRewindDraft => async (isRewindCurrent, onPreparedRevision) => {
    const sourceController = controllerRef.current;
    const { readDraftSnapshot, saveDraftIfRevision } = sourceController;
    const profile = sourceController.state.activeProfile;
    const guard = operationGuardRef.current;
    const token = guard.capture(session.id);
    const epoch = sendEpochRef.current;
    const surface = draftSaveSurfaceRef.current;
    const ownerDocument = composerStackRef.current?.ownerDocument;
    const liveDraft: ComposerDraft = {
      text: textRef.current, editorDocument: editorDocumentRef.current, deliveryMode, extraDirectoryIds,
      attachments: attachmentsRef.current, mentions: mentionsRef.current, inlineMentionRanges: inlineMentionRangesRef.current,
      browserComments: browserCommentsRef.current
    };
    const current = () => isRewindCurrent() && composerMountedRef.current && ownerDocument !== undefined
      && composerStackRef.current?.isConnected === true && composerStackRef.current.ownerDocument === ownerDocument
      && epoch !== undefined && sendEpochRef.current === epoch && surface !== undefined && draftSaveSurfaceRef.current === surface
      && controllerRef.current.readDraftSnapshot === readDraftSnapshot && controllerRef.current.saveDraftIfRevision === saveDraftIfRevision
      && hydratedDraftOwnerRef.current === voiceDictionaryOwnerKey && resourceCommandStateRef.current.owner === sendOwner
      && sendStateRef.current.connected && !resourceCommandStateRef.current.locked
      && !resourceCommandStateRef.current.bashMode && !composerIsComposingRef.current
      && operationGuardRef.current === guard && guard.ownsActivation(token) && guard.draftUnchanged(token)
      && textRef.current === liveDraft.text && editorDocumentRef.current === liveDraft.editorDocument
      && guard.activeSubmission(session.id) === undefined;
    if (!current() || !composerDraftIsEmpty(liveDraft)) return undefined;
    const waitForSaves = () => Promise.all([draftSaveChainRef.current, pendingComposerDraftSave(profile?.serverId, profile?.id, session.id)]);
    const discardPendingEmptySave = (hydrationOnly: boolean): boolean => {
      const pending = pendingDraftSaveRef.current;
      if (pending?.ownerKey !== voiceDictionaryOwnerKey || pending.queued) return true;
      if (pending.guard !== guard || pending.surface !== surface || !guard.ownsActivation(pending.token)
        || !guard.draftUnchanged(pending.token) || !sameObjectiveInvocationDraft(pending.draft, liveDraft)) return false;
      if (!hydrationOnly || pending.token.draftRevision === 0) pendingDraftSaveRef.current = undefined;
      return true;
    };
    // An empty hydration autosave could overwrite a newer draft before the CAS.
    if (!discardPendingEmptySave(true)) return undefined;
    await waitForSaves();
    if (!current()) return undefined;
    if (ownerDocument !== undefined && failedComposerDraftSave(profile?.serverId, profile?.id, session.id, voiceDictionaryOwnerKey, ownerDocument) !== undefined) return undefined;
    const stored = await readDraftSnapshot(session.id);
    if (!current() || (stored.draft !== undefined
      && (!sameObjectiveInvocationDraft(stored.draft, liveDraft) || !discardPendingEmptySave(false)))) return undefined;

    onPreparedRevision?.(stored.revision);
    return async (text) => {
      if (!current()) return;
      await waitForSaves();
      if (!current() || !discardPendingEmptySave(false)) return;
      const editorDocument = plainTextToComposerDocument(text);
      const replacement: ComposerDraft = { ...liveDraft, text: composerDocumentPlainText(editorDocument), editorDocument };
      const revision = await saveDraftIfRevision(session.id, replacement, stored.revision);
      if (revision === undefined || !current()) return;
      const confirmed = await readDraftSnapshot(session.id);
      if (!current() || confirmed.revision !== revision || confirmed.draft === undefined
        || !sameObjectiveInvocationDraft(confirmed.draft, replacement) || !guard.consumeUnchangedDraft(token)) return;
      pendingDraftSaveRef.current = undefined;
      persistedRewindDraftRef.current = { ownerKey: voiceDictionaryOwnerKey, guard, token: guard.capture(session.id), draft: replacement };
      hydratedDraftRevisionRef.current = revision;
      onDraftMutation?.();
      editorRevisionRef.current += 1;
      resetHistoryNavigation();
      closePalette();
      builtinSkillIntentRef.current = undefined;
      editorDocumentRef.current = editorDocument;
      textRef.current = replacement.text;
      setEditorDocument(editorDocument);
      setText(replacement.text);
      requestComposerFrame(() => richEditorRef.current?.focus());
    };
  });

  useLayoutEffect(() => {
    const ownerKey = voiceDictionaryOwnerKey;
    const ownerWindow = composerStackRef.current?.ownerDocument.defaultView;
    if (ownerWindow === null || ownerWindow === undefined) return;
    const surface = {};
    draftSaveSurfaceRef.current = surface;
    const flush = (): void => flushPendingDraftSave(ownerKey);
    ownerWindow.addEventListener("pagehide", flush);
    ownerWindow.addEventListener("pageshow", flush);
    return () => {
      flush();
      if (draftSaveSurfaceRef.current === surface) draftSaveSurfaceRef.current = undefined;
      ownerWindow.removeEventListener("pagehide", flush);
      ownerWindow.removeEventListener("pageshow", flush);
      if (savedDraftTimerRef.current !== undefined) {
        ownerWindow.clearTimeout(savedDraftTimerRef.current);
        savedDraftTimerRef.current = undefined;
      }
    };
  }, [controller.saveDraft, draftRead, voiceRoot?.ownerDocument]);

  useLayoutEffect(() => {
    if (readOnly || hydratedSession !== session.id || hydratedDraftOwnerRef.current !== voiceDictionaryOwnerKey || (submissionKind !== undefined && submissionKind !== "send")) return;
    const ownerDocument = composerStackRef.current?.ownerDocument;
    const ownerWindow = ownerDocument?.defaultView;
    const surface = draftSaveSurfaceRef.current;
    if (ownerDocument === undefined || ownerWindow === null || ownerWindow === undefined || surface === undefined) return;
    const guard = operationGuardRef.current;
    const owner = guard.capture(session.id);
    const profile = controller.state.activeProfile;
    // Opening a saved draft must not replace its pending paired edit with a local-only save.
    if (owner.draftRevision === 0 && !failedComposerDraftSave(profile?.serverId, profile?.id, session.id, voiceDictionaryOwnerKey, ownerDocument)) return;
    const draft = {
      text,
      ...(voiceDictation && text.trim() !== "" ? { voiceDictation: true } : {}),
      ...(partnerReplyQuote ? { replyQuote: partnerReplyQuote } : {}),
      ...(partnerTodoQuote ? { todoQuote: { partnerId: partnerTodoQuote.partnerId, todoId: partnerTodoQuote.todoId, revision: partnerTodoQuote.revision, title: partnerTodoQuote.title } } : {}),
      builtinSkillIntent: builtinSkillIntentForText(text, builtinSkillIntentRef.current),
      editorDocument,
      deliveryMode: draftDeliveryMode ?? deliveryMode,
      mentions,
      inlineMentionRanges,
      attachments,
      browserComments,
      ...(extraDirectoriesSupported && extraDirectoryIds !== undefined ? { extraDirectoryIds } : {})
    } satisfies ComposerDraft;
    if (rewindDraftContinuation !== undefined && session.generation > rewindDraftContinuation.sourceGeneration
      && rewindDraftContinuation.isCurrent() && composerDraftIsEmpty(draft)) return;
    const persistedRewind = persistedRewindDraftRef.current;
    if (persistedRewind?.ownerKey === voiceDictionaryOwnerKey && persistedRewind.guard === guard
      && guard.ownsActivation(persistedRewind.token) && guard.draftUnchanged(persistedRewind.token)
      && sameObjectiveInvocationDraft(persistedRewind.draft, draft)) return;
    persistedRewindDraftRef.current = undefined;
    const pending: PendingComposerDraftSave = {
      ...(session.composerDraftSync && !guest && partnerDraftEligible && !effectiveBashMode
        && !rewindDraftContinuation && !submissionKind && !voiceActive
        ? { paired: { backendId: session.backendId, targetId: session.targetId, generation: session.generation } } : {}),
      ownerKey: voiceDictionaryOwnerKey,
      serverId: profile?.serverId,
      profileId: profile?.id,
      surface,
      ownerDocument,
      sessionId: session.id,
      controller: controllerRef.current,
      guard,
      token: owner,
      draft,
      queued: false
    };
    pendingDraftSaveRef.current = pending;
    const timer = ownerWindow.setTimeout(() => {
      if (pendingDraftSaveRef.current === pending && guard.ownsActivation(owner)) queuePendingDraftSave(pending);
    }, 420);
    return () => {
      ownerWindow.clearTimeout(timer);
    };
  }, [controller.saveDraft, attachments, browserComments, deliveryMode, draftDeliveryMode, editorDocument, extraDirectoriesSupported, extraDirectoryIds, hydratedSession, mentions, inlineMentionRanges, partnerReplyQuote, partnerTodoQuote, partnerDraftEligible, readOnly, rewindDraftContinuation, session.id, session.generation, session.backendId, session.targetId, session.composerDraftSync, guest, effectiveBashMode, voiceActive, voiceDictation, submissionKind, text, voiceDictionaryOwnerKey]);

  useEffect(() => {
    const continuation = rewindDraftContinuation;
    const confirmation = continuation?.confirmation;
    if (continuation === undefined || confirmation === undefined || session.generation < confirmation.generation
      || hydratedSession !== session.id || hydratedDraftOwnerRef.current !== voiceDictionaryOwnerKey || !continuation.isCurrent()) return;
    const prepare = rewindDraftRef?.current;
    if (prepare === undefined || prepare === null) return;
    let retired = false;
    const isCurrent = () => !retired && continuation.isCurrent();
    void (async () => {
      try {
        let revision: number | undefined;
        const restore = await prepare(isCurrent, prepared => { revision = prepared; });
        if (!isCurrent()) return;
        if (restore !== undefined && revision === continuation.revision) {
          const generation = await confirmation.readGeneration();
          if (!isCurrent() || (generation !== undefined && generation > session.generation)) return;
          if (generation === session.generation) await restore(continuation.text);
        }
        if (!retired) continuation.finish();
      } catch (error) { if (!retired) continuation.finish(error); }
    })();
    return () => { retired = true; };
  }, [hydratedSession, rewindDraftContinuation, rewindDraftRef, session.id, session.generation, voiceDictionaryOwnerKey]);

  useEffect(() => {
    const handoff = objectiveDialogHandoff;
    if (readOnly || handoff === undefined || onOpenObjective === undefined
      || hydratedSession !== session.id || hydratedDraftOwnerRef.current !== voiceDictionaryOwnerKey
      || appliedObjectiveDialogHandoffRef.current === handoff.id
      || !objectiveDialogRequestMatchesOwner(handoff, controller, session)) return;
    const sourceGuard = operationGuardRef.current;
    const owner = sourceGuard.capture(session.id);
    const sourceController = controllerRef.current;
    const sourceOwnerKey = voiceDictionaryOwnerKey;
    const sourceDraft = {
      text,
      editorDocument,
      deliveryMode,
      mentions,
      inlineMentionRanges,
      attachments,
      browserComments,
      ...(extraDirectoriesSupported && extraDirectoryIds !== undefined ? { extraDirectoryIds } : {})
    } satisfies ComposerDraft;
    const matchesExpectedDraft = sameObjectiveInvocationDraft(sourceDraft, handoff.expectedDraft);
    if (!matchesExpectedDraft) {
      const justRestoredRecovery = restoredObjectiveDialogHandoffRecoveryRef.current;
      if (justRestoredRecovery?.requestId === handoff.id
        && rejectedFirstInputRecovery?.eventId === justRestoredRecovery.eventId
        && sameObjectiveInvocationDraft(rejectedFirstInputRecovery.input, handoff.expectedDraft)) {
        restoredObjectiveDialogHandoffRecoveryRef.current = undefined;
        return;
      }
      if (owner.draftRevision === 0 && composerDraftIsEmpty(sourceDraft)) {
        if (restoringObjectiveDialogHandoffRef.current !== handoff.id) {
          restoringObjectiveDialogHandoffRef.current = handoff.id;
          sourceGuard.markDraftEdited(session.id);
          onDraftMutation?.();
          editorRevisionRef.current += 1;
          const restoredDocument = normalizeComposerDocument(handoff.expectedDraft.editorDocument, handoff.expectedDraft.text);
          const restoredText = composerDocumentPlainText(restoredDocument);
          const restoredMentions = handoff.expectedDraft.mentions;
          editorDocumentRef.current = restoredDocument;
          textRef.current = restoredText;
          mentionsRef.current = restoredMentions;
          attachmentsRef.current = handoff.expectedDraft.attachments;
          browserCommentsRef.current = handoff.expectedDraft.browserComments ?? [];
          setEditorDocument(restoredDocument);
          setText(restoredText);
          setMentions(restoredMentions);
          replaceInlineMentionRanges(restoreComposerInlineMentionRanges(restoredText, restoredMentions, handoff.expectedDraft.inlineMentionRanges));
          setExtraDirectoryIds(handoff.expectedDraft.extraDirectoryIds);
          setDeliveryMode(handoff.expectedDraft.deliveryMode);
          setAttachments((current) => {
            revokeAttachments(current);
            return handoff.expectedDraft.attachments.map(withAttachmentPreview);
          });
          setBrowserComments((current) => {
            revokeBrowserCommentPreviews(current);
            return (handoff.expectedDraft.browserComments ?? []).map(withBrowserCommentPreview);
          });
          void enqueueDraftSave(draftSaveChainRef, { current: sourceController }, session.id, handoff.expectedDraft).catch(() => undefined);
        }
        return;
      }
      appliedObjectiveDialogHandoffRef.current = handoff.id;
      onObjectiveDialogHandoffRejected?.(handoff.id);
      return;
    }
    restoredObjectiveDialogHandoffRecoveryRef.current = undefined;
    restoringObjectiveDialogHandoffRef.current = undefined;
    appliedObjectiveDialogHandoffRef.current = handoff.id;
    onOpenObjective(() => {
      const currentHandoff = objectiveDialogHandoffRef.current;
      if (!matchesExpectedDraft || currentHandoff?.id !== handoff.id
        || hydratedDraftOwnerRef.current !== sourceOwnerKey
        || operationGuardRef.current !== sourceGuard || !sourceGuard.ownsActivation(owner)
        || !objectiveDialogRequestMatchesOwner(handoff, controllerRef.current, session)
        || !sourceGuard.consumeUnchangedDraft(owner)) return;
      resetHistoryNavigation();
      closePalette();
      editorRevisionRef.current += 1;
      const clearedDocument = emptyComposerDocument();
      editorDocumentRef.current = clearedDocument;
      textRef.current = "";
      mentionsRef.current = [];
      attachmentsRef.current = [];
      browserCommentsRef.current = [];
      setEditorDocument(clearedDocument);
      setText("");
      setMentions([]);
      replaceInlineMentionRanges([]);
      setExtraDirectoryIds(undefined);
      setAttachments((current) => { revokeAttachments(current); return []; });
      setBrowserComments((current) => { revokeBrowserCommentPreviews(current); return []; });
      setAttachmentError(undefined);
      requestComposerFrame(() => richEditorRef.current?.focus());
      void enqueueDraftSave(draftSaveChainRef, { current: sourceController }, session.id, {
        text: "",
        editorDocument: clearedDocument,
        deliveryMode,
        mentions: [],
        attachments: [],
        browserComments: []
      }).catch(() => undefined);
    }, handoff);
  }, [
    attachments,
    browserComments,
    controller,
    deliveryMode,
    editorDocument,
    extraDirectoriesSupported,
    extraDirectoryIds,
    hydratedSession,
    inlineMentionRanges,
    mentions,
    objectiveDialogHandoff,
    onDraftMutation,
    onOpenObjective,
    onObjectiveDialogHandoffRejected,
    readOnly,
    rejectedFirstInputRecovery,
    session,
    supportedModes,
    text,
    voiceDictionaryOwnerKey
  ]);

  useEffect(() => () => {
    revokeAttachments(attachmentsRef.current);
    revokeBrowserCommentPreviews(browserCommentsRef.current);
  }, []);

  const updateDocument = (nextDocument: JSONContent, isComposing: boolean, mapRanges?: (ranges: readonly ComposerInlineMentionRange[]) => readonly ComposerInlineMentionRange[]): void => {
    if (hydratedSession !== session.id) return;
    composerIsComposingRef.current = isComposing;
    markDraftEdited(session.id);
    editorRevisionRef.current += 1;
    resetHistoryNavigation();
    const next = composerDocumentPlainText(nextDocument);
    observeVoiceDictionaryEdit(next, isComposing);
    const nextRanges = mapRanges?.(inlineMentionRangesRef.current) ?? [];
    setEditorDocument(nextDocument);
    textRef.current = next;
    setText(next);
    replaceInlineMentionRanges(nextRanges);
    setMentions((current) => composerMentionsFromRanges(current, nextRanges));
    const root = composerStackRef.current?.querySelector<HTMLElement>(".composer-rich-editor__content") ?? null;
    const caret = composerCaretTextOffset(root, root?.ownerDocument.getSelection() ?? null) ?? next.length;
    lastComposerCaretRef.current = caret;
    const mentionTrigger = canMention && !isComposing && !bashMode ? detectComposerInlineMention(next, caret, nextRanges) : null;
    if (mentionTrigger !== null) {
      retireTypedCommand();
      if (suppressedInlineMentionFromRef.current !== mentionTrigger.from) {
        const activation = { ...mentionTrigger, source: "typed" as const };
        inlineMentionActivationRef.current = activation;
        setInlineMentionActivation(activation);
        setInlineMentionActiveIndex(0);
        setPalette("mention");
      }
      return;
    }
    if (suppressedInlineMentionFromRef.current !== undefined) suppressedInlineMentionFromRef.current = undefined;
    retireTypedInlineMention();
    activateTypedCommand(
      next,
      caret,
      isComposing,
      resolveUserShellDraft(next, bashMode, bashExcluded) !== null
    );
  };

  useEffect(() => {
    const ownerDocument = composerStackRef.current?.ownerDocument;
    const ownerWindow = ownerDocument?.defaultView;
    if (ownerDocument === undefined || ownerWindow === null || ownerWindow === undefined) return;
    const trackComposerSelection = (): void => {
      if (pluginApproval) return;
      const root = composerStackRef.current?.querySelector<HTMLElement>(".composer-rich-editor__content") ?? null;
      const selection = ownerWindow.getSelection();
      const caret = composerCaretTextOffset(root, selection);
      if (caret === undefined) return;
      lastComposerCaretRef.current = caret;
      if (composerLocked || effectiveBashMode || composerIsComposingRef.current) {
        retireTypedInlineMention();
        retireTypedCommand();
        return;
      }
      const detectedMention = canMention
        ? detectComposerInlineMention(textRef.current, caret, inlineMentionRangesRef.current)
        : null;
      if (detectedMention !== null) {
        retireTypedCommand();
        if (suppressedInlineMentionFromRef.current === detectedMention.from) return;
        const previous = inlineMentionActivationRef.current;
        if (
          previous?.source === "typed"
          && previous.from === detectedMention.from
          && previous.to === detectedMention.to
          && previous.query === detectedMention.query
          && previous.quoted === detectedMention.quoted
        ) return;
        const activation = { ...detectedMention, source: "typed" as const };
        inlineMentionActivationRef.current = activation;
        setInlineMentionActivation(activation);
        setInlineMentionActiveIndex(0);
        setPalette("mention");
        return;
      }
      suppressedInlineMentionFromRef.current = undefined;
      retireTypedInlineMention();
      activateTypedCommand(textRef.current, caret, false, false);
    };
    ownerDocument.addEventListener("selectionchange", trackComposerSelection);
    return () => ownerDocument.removeEventListener("selectionchange", trackComposerSelection);
  }, [composerLocked, effectiveBashMode, canMention, voiceRoot?.ownerDocument, pluginApproval]);

  const handleHistoryNavigation = (event: KeyboardEvent, activeDocument: JSONContent): boolean => {
    if (composerLocked || palette !== undefined || event.isComposing || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return false;
    const historyText = composerDocumentIsEmpty(activeDocument) ? "" : (text || "\uFFFC");
    const intent = resolveComposerHistoryKey(
      event.key,
      historyText,
      historyIndex,
      messageHistory.length,
      historyIndex >= 0 && hydratedHistoryDraftRef.current === composerHistoryDraftSignature(activeDocument)
    );
    if (intent === null) return false;
    const nextEntry = intent.index < 0 ? historyDraftRef.current : messageHistory[intent.index];
    if (nextEntry === undefined) return false;
    event.preventDefault();
    if (historyIndex < 0) historyDraftRef.current = { text, mentions, inlineMentionRanges, editorDocument: activeDocument };
    markDraftEdited(session.id);
    setHistoryIndex(intent.index);
    textRef.current = nextEntry.text;
    setText(nextEntry.text);
    setEditorDocument(nextEntry.editorDocument);
    if (intent.index < 0) {
      setMentions(historyDraftRef.current?.mentions ?? []);
      replaceInlineMentionRanges(historyDraftRef.current?.inlineMentionRanges ?? []);
      historyDraftRef.current = undefined;
      hydratedHistoryDraftRef.current = undefined;
    } else {
      updateVoiceDictation(false);
      setMentions([]);
      replaceInlineMentionRanges([]);
      hydratedHistoryDraftRef.current = composerHistoryDraftSignature(nextEntry.editorDocument);
    }
    requestComposerFrame(() => richEditorRef.current?.focus("end"));
    return true;
  };

  const canEditNextDraft = submissionKind === "send" && !offline && !composerEditorLocked && hydratedSession === session.id
    && (partnerConversation === undefined || partnerConversation.confirmed);
  const addFiles = (files: FileList | readonly File[], annotationStrokes?: AttachmentDraft["annotationStrokes"], nextDraft = false): void => {
    if (composerLocked && !(nextDraft && canEditNextDraft)) return;
    setAttachmentError(undefined);
    const maximumItems = attachmentPolicy.maximumItems;
    const maximumBytes = attachmentPolicy.maximumBytes;
    const available = maximumItems === undefined
      ? files.length
      : Math.max(0, maximumItems - attachments.length - browserComments.length);
    const next: AttachmentDraft[] = [];
    for (const file of [...files].slice(0, available)) {
      const kind = file.type.startsWith("image/") ? "image" as const : "file" as const;
      if ((kind === "image" && !attachmentPolicy.images) || (kind === "file" && !attachmentPolicy.files)) {
        setAttachmentError(t("composer.attachmentUnsupported", { name: file.name }));
        continue;
      }
      if (maximumBytes !== undefined && file.size > maximumBytes) {
        setAttachmentError(t("composer.attachmentTooLarge", { name: file.name, limit: formatBytes(maximumBytes) }));
        continue;
      }
      next.push({ id: randomUuid(), file, kind, ...(kind === "image" ? { previewUrl: URL.createObjectURL(file),
        ...(annotationStrokes ? { annotationStrokes } : {}) } : {}) });
    }
    if (maximumItems !== undefined && [...files].length > available) setAttachmentError(t("composer.attachmentCount", { count: maximumItems }));
    if (next.length > 0) {
      promptRecommendationStore.dismiss(session.id);
      markDraftEdited(session.id);
      setAttachments((current) => [...current, ...next]);
    }
  };

  const startCapture = useRegionCaptureComposer({
    owner: session.remoteWorkspace?.kind === "ssh" || workspace?.remoteWorkspace?.kind === "ssh"
      ? undefined : authenticatedConnectionKey(controller.state), address: taskCaptureAddress(session), root: voiceRoot,
    policy: attachmentPolicy, disabled: readOnly || effectiveBashMode, locked: composerLocked,
    close: () => closePalette(false), failed: () => setAttachmentError(t("composer.captureUnavailable")),
    insert: file => { addFiles([file]); richEditorRef.current?.focus("end"); },
    insertDuringSend: canEditNextDraft ? file => { addFiles([file], undefined, true); richEditorRef.current?.focus("end"); } : undefined
  });

  const addUserFiles = (source: FileList | readonly File[]) => {
    if (composerLocked || effectiveBashMode) return;
    const files = Array.from(source);
    if (!files.length) return;
    if (!files.some(pluginComposer.matchesFile)) { addFiles(files); return; }
    const guard = operationGuardRef.current, token = guard.capture(session.id);
    const epoch = sendEpochRef.current, sourceText = textRef.current, sourceDocument = editorDocumentRef.current;
    const insertText = insertAppTextRef.current;
    const currentDraft = () => composerMountedRef.current && sendEpochRef.current === epoch && epoch !== undefined
      && resourceCommandStateRef.current.owner === sendOwner && guard === operationGuardRef.current && guard.ownsActivation(token)
      && guard.draftUnchanged(token) && sourceText === textRef.current && sourceDocument === editorDocumentRef.current;
    const fail = () => setAttachmentError(t("extensions.composer.failed"));
    const maximum = attachmentPolicy.maximumItems;
    if (maximum !== undefined && files.length + attachments.length + browserComments.length > maximum) {
      // Preserve the existing admission limit before sharing any selected bytes.
      setAttachmentError(t("composer.attachmentCount", { count: maximum }));
      return;
    }
    setAttachmentError(undefined);
    const processing = pluginComposer.handleFiles(files, currentDraft, result => {
      if (maximum !== undefined && result.files.length + attachments.length + browserComments.length > maximum) {
        setAttachmentError(t("composer.attachmentCount", { count: maximum }));
        return;
      }
      if (result.files.some(file => file.type.startsWith("image/") ? !attachmentPolicy.images : !attachmentPolicy.files)
        || attachmentPolicy.maximumBytes !== undefined && result.files.some(file => file.size > attachmentPolicy.maximumBytes!)) {
        fail();
        return;
      }
      if (result.text && !insertText(result.text)) { fail(); return; }
      if (result.files.length) addFiles(result.files);
    }, fail);
    if (!processing) addFiles(files);
  };

  const attachmentPickerAdmission = () => ({
    owner: sendOwner,
    epoch: sendEpochRef.current,
    connected: controller.state.connectionState === "connected",
    locked: composerLocked || effectiveBashMode,
    images: attachmentPolicy.images,
    files: attachmentPolicy.files
  });
  const openAttachmentPicker = (
    requirement: ComposerAttachmentPickerRequirement = "either",
    requireConnection = false
  ): void => {
    if (attachmentPicker.open(fileInputRef.current, attachmentPickerAdmission(), requirement, requireConnection)) closePalette();
  };
  const consumeAttachmentPicker = (input: HTMLInputElement): void => {
    const files = attachmentPicker.consume(input, input.files, attachmentPickerAdmission());
    if (files.length > 0) addUserFiles(files);
  };

  const updateInternalDrop = (dataTransfer: DataTransfer, clientX: number, clientY: number): boolean => {
    const state = classifyComposerInternalDrop(dataTransfer, workspace?.id, mentionPolicy.directories, workspacePathStyle);
    if (state.kind === "none") {
      richEditorRef.current?.routeReferenceDrop({ kind: "cancel" });
      return false;
    }
    setDragging(false);
    if (state.kind === "invalid" || effectiveBashMode || composerLocked) {
      richEditorRef.current?.routeReferenceDrop({ kind: "cancel" });
      return true;
    }
    if (richEditorRef.current?.routeReferenceDrop({ kind: "start" }) !== true) return true;
    richEditorRef.current.routeReferenceDrop({ kind: "move", clientX, clientY });
    return true;
  };

  const consumeInternalDrop = (dataTransfer: DataTransfer, clientX: number, clientY: number): boolean => {
    const state = classifyComposerInternalDrop(dataTransfer, workspace?.id, mentionPolicy.directories, workspacePathStyle);
    if (state.kind === "none") {
      richEditorRef.current?.routeReferenceDrop({ kind: "cancel" });
      return false;
    }
    setDragging(false);
    if (state.kind !== "ready" || effectiveBashMode || composerLocked) {
      richEditorRef.current?.routeReferenceDrop({ kind: "cancel" });
      return true;
    }
    if (richEditorRef.current?.routeReferenceDrop({ kind: "start" }) !== true
      || richEditorRef.current.routeReferenceDrop({ kind: "commit", clientX, clientY, insertion: state.insertion }) !== true) {
      richEditorRef.current?.routeReferenceDrop({ kind: "cancel" });
      return true;
    }
    closePalette();
    setBashMode(false);
    return true;
  };

  useLayoutEffect(() => {
    setDragging(false);
    richEditorRef.current?.routeReferenceDrop({ kind: "cancel" });
    return () => { richEditorRef.current?.routeReferenceDrop({ kind: "cancel" }); };
  }, [composerLocked, effectiveBashMode, session.generation, session.id, workspace?.id]);

  useEffect(() => {
    const ownerDocument = voiceRoot?.ownerDocument;
    if (ownerDocument === undefined) return;
    const cancelDrop = (): void => {
      setDragging(false);
      richEditorRef.current?.routeReferenceDrop({ kind: "cancel" });
    };
    ownerDocument.addEventListener("dragend", cancelDrop);
    return () => ownerDocument.removeEventListener("dragend", cancelDrop);
  }, [voiceRoot?.ownerDocument]);

  useEffect(() => {
    if (
      readOnly
      || hydratedSession !== session.id
      || attachmentInsertion === undefined
      || attachmentInsertion.sessionId !== session.id
      || appliedAttachmentInsertionRef.current === attachmentInsertion.id
    ) return;
    appliedAttachmentInsertionRef.current = attachmentInsertion.id;
    addFiles([attachmentInsertion.file], attachmentInsertion.annotationStrokes);
    requestComposerFrame(() => richEditorRef.current?.focus("end"));
  }, [attachmentInsertion, hydratedSession, readOnly, session.id]);

  const finishSubmission = (sessionId: string, kind: ComposerSubmissionKind, guard = operationGuardRef.current): void => {
    guard.finishSubmission(sessionId, kind);
    if (operationGuardRef.current === guard && guard.activeSessionId === sessionId) setSubmissionKind(guard.activeSubmission(sessionId));
  };

  const sendDraft = (
    modeOverride?: DeliveryMode,
    completedDocument?: JSONContent,
    runtimeApplicationCommand?: "learn" | "goal" | "joko-make" | "joko-make-doctor",
    pinnedController?: AppController,
    quotaChoice?: { readonly suggestionKey: string; readonly remember: boolean } | null
  ): void => {
    const sourceController = pinnedController ?? controllerRef.current;
    const offline = sourceController.state.connectionState === "offline";
    if (readOnly || runtimeCatalogPending && !offline) return;
    const queueInput = sourceController.inputRecovery?.queue;
    if (offline && (!queueInput || !sourceController.inputRecovery?.canQueue?.(session.id, session.generation)
      || effectiveBashMode || partnerPresentation)) return;
    const sourceControllerRef = { current: sourceController };
    const sourceGuard = operationGuardRef.current;
    const sourceOwnerKey = voiceDictionaryOwnerKey;
    const sourceServerId = sourceController.state.activeProfile?.serverId;
    const sourceProfileId = sourceController.state.activeProfile?.id;
    const sourceDraftStillClearable = (sessionId: string, token: ComposerOwnershipToken): boolean => {
      if (!composerMountedRef.current) return false;
      const current = currentDraftOwnerRef.current;
      if (current.serverId !== sourceServerId || current.sessionId !== sessionId) return true;
      return current.key === sourceOwnerKey && operationGuardRef.current === sourceGuard && sourceGuard.ownsActivation(token);
    };
    const recommendationAtSend = completedDocument === undefined && recommendationVisible !== undefined && composerDocumentIsEmpty(editorDocument)
      ? recommendationVisible
      : undefined;
    const draftDocument = completedDocument ?? (recommendationAtSend === undefined ? editorDocument : plainTextToComposerDocument(recommendationAtSend));
    const draftText = composerDocumentPlainText(draftDocument);
    if (beforeCheckout && (draftText.trimStart().startsWith("/") || mentionsRef.current.length > 0)) return;
    if (recommendationAtSend !== undefined) {
      markDraftEdited(session.id);
      promptRecommendationStore.dismiss(session.id);
      editorDocumentRef.current = draftDocument;
      setEditorDocument(draftDocument);
      textRef.current = draftText;
      setText(draftText);
    }
    if (effectiveBashMode) {
      const command = shellDraft?.command ?? "";
      if (!bashPermitted || command.length === 0 || attachments.length > 0) return;
      const sourceSessionId = session.id;
      const owner = sourceGuard.capture(sourceSessionId);
      if (!sourceGuard.beginSubmission(sourceSessionId, "bash")) return;
      promptRecommendationStore.dismiss(sourceSessionId);
      const sourceDeliveryMode = deliveryMode;
      const retainedQuoteDocument = composerDocumentKeepingQuotes(editorDocument);
      setSubmissionKind("bash");
      runAction(`user-shell:${sourceSessionId}`, async () => {
        try {
          await sourceController.executeUserShell(sourceSessionId, command, shellDraft?.excludeFromContext ?? bashExcluded);
          if (operationGuardRef.current === sourceGuard && sourceGuard.ownsActivation(owner)) onLocalSend(sourceSessionId);
          if (!sourceGuard.consumeUnchangedDraft(owner)) return;
          if (!sourceDraftStillClearable(sourceSessionId, owner)) return;
          if (operationGuardRef.current === sourceGuard && sourceGuard.ownsActivation(owner)) {
            resetHistoryNavigation();
            closePalette();
            textRef.current = "";
            setText("");
            setEditorDocument(retainedQuoteDocument);
            setMentions([]);
            replaceInlineMentionRanges([]);
            setBashMode(false);
          }
          await enqueueDraftSave(draftSaveChainRef, sourceControllerRef, sourceSessionId, { text: "", editorDocument: retainedQuoteDocument, deliveryMode: sourceDeliveryMode, mentions: [], attachments: [] });
        } finally {
          finishSubmission(sourceSessionId, "bash", sourceGuard);
        }
      });
      return;
    }
    const parsedBuiltInCommand = composerBuiltInCommand(draftText, commandOptions);
    if (offline && parsedBuiltInCommand) {
      setAttachmentError(t("composer.inputUnavailable"));
      return;
    }
    const parsedApplicationCommand = parsedBuiltInCommand?.kind === "learn" || parsedBuiltInCommand?.kind === "objective" || parsedBuiltInCommand?.kind === "personalDevelopment";
    const applicationCommandName = parsedBuiltInCommand?.kind === "learn" ? "learn"
      : parsedBuiltInCommand?.kind === "objective" ? "goal" : parsedBuiltInCommand?.kind === "personalDevelopment"
        ? parsedBuiltInCommand.mode === "check" ? "joko-make-doctor" : "joko-make" : undefined;
    const builtInCommand = applicationCommandName !== undefined && runtimeApplicationCommand === applicationCommandName
      ? undefined
      : browserComments.length === 0 || parsedApplicationCommand
        ? parsedBuiltInCommand
        : undefined;
    if (builtInCommand?.kind === "personalDevelopment") {
      if (builtInCommand.mode === "check" ? builtInCommand.request.length > 0 : !builtInCommand.request.trim() || builtInCommand.request.length > 4000) {
        setAttachmentError(t(builtInCommand.mode === "check" ? "personalDevelopment.doctorUsage" : "personalDevelopment.usage")); return;
      }
      if (attachments.length > 0 || mentions.length > 0 || browserComments.length > 0 || composerDocumentQuotes(draftDocument).length > 0
        || (extraDirectoryIds?.length ?? 0) > 0 || !composerDocumentIsPlainTextInvocation(draftDocument)) {
        setAttachmentError(t("personalDevelopment.noAttachments")); return;
      }
      const sourceSessionId = session.id, owner = sourceGuard.capture(sourceSessionId), sourceSendOwner = sendOwner;
      if (!sourceGuard.beginSubmission(sourceSessionId, "send")) return;
      setSubmissionKind("send"); closePalette();
      const sourceDeliveryMode = deliveryMode;
      const close = (): void => { setPersonalDevelopmentLaunch(undefined); finishSubmission(sourceSessionId, "send", sourceGuard); };
      const accepted = (createdSessionId?: string): void => runAction(`personal-development-create:${sourceSessionId}`, async () => {
          try {
            if (operationGuardRef.current !== sourceGuard || !sourceGuard.ownsActivation(owner)) return;
            if (sourceDraftStillClearable(sourceSessionId, owner) && sourceGuard.consumeUnchangedDraft(owner)) {
              resetHistoryNavigation(); textRef.current = ""; setText(""); setEditorDocument(emptyComposerDocument());
              setMentions([]); replaceInlineMentionRanges([]);
              await enqueueDraftSave(draftSaveChainRef, sourceControllerRef, sourceSessionId,
                { text: "", editorDocument: emptyComposerDocument(), deliveryMode: sourceDeliveryMode, mentions: [], attachments: [] });
            }
            if (operationGuardRef.current !== sourceGuard || !sourceGuard.ownsActivation(owner)) return;
            if (createdSessionId !== undefined) controller.navigate({ kind: "session", sessionId: createdSessionId });
            else { controller.navigate({ kind: "settings" }); window.location.hash = "#/settings/about/personalDevelopment"; }
          } finally { close(); }
        });
      const open = (): void => setPersonalDevelopmentLaunch({ sessionId: sourceSessionId, owner: sourceSendOwner, request: builtInCommand.request,
        originSessionId: sourceSessionId, targetId: session.targetId, providerId: session.model?.providerId ?? "", modelId: session.model?.modelId ?? "",
        onClose: close, onCreated: accepted
      });
      const request = new AbortController(), sourceEpoch = sendEpochRef.current;
      const flight = { owner: sourceSendOwner, controller: request }; applicationCommandFlightRef.current = flight;
      runAction(`personal-development-command:${sourceSessionId}`, async () => {
        let opened = false;
        const current = (): boolean => !request.signal.aborted && operationGuardRef.current === sourceGuard
          && sourceGuard.ownsActivation(owner) && sourceGuard.draftUnchanged(owner) && sendEpochRef.current === sourceEpoch
          && sendStateRef.current.owner === sourceSendOwner && sendStateRef.current.connected;
        try {
          if (!current()) return;
          const currentCommands = await sourceController.listCommands(sourceSessionId, request.signal);
          if (!current()) return;
          const name = builtInCommand.mode === "check" ? "joko-make-doctor" : "joko-make";
          if (runtimeCommandOwnsApplicationCommand(currentCommands, name)) {
            finishSubmission(sourceSessionId, "send", sourceGuard);
            sendDraft(sourceDeliveryMode, draftDocument, name, sourceController); return;
          }
          if (builtInCommand.mode === "prepare") { open(); opened = true; }
          else {
            const id = randomUuid(), draft = { mode: "check", request: "", title: t("personalDevelopment.doctorTitle"), sessionId: sourceSessionId,
              targetId: session.targetId, providerId: session.model?.providerId ?? "", modelId: session.model?.modelId ?? "",
              permissionMode: session.permissionMode, planMode: session.planMode, fastMode: false };
            const forget = rememberPersonalDevelopmentDoctor(sourceController, draft, id);
            const report = await sourceController.startPersonalDevelopmentDoctor(draft, id, request.signal);
            forget(); if (current()) accepted(report.sessionId || sourceSessionId);
          }
        } finally {
          if (applicationCommandFlightRef.current === flight) applicationCommandFlightRef.current = undefined;
          request.abort(); if (!opened) finishSubmission(sourceSessionId, "send", sourceGuard);
        }
      });
      return;
    }
    if (builtInCommand?.kind === "objective") {
      const sourceSessionId = session.id;
      const owner = sourceGuard.capture(sourceSessionId);
      if (!sourceGuard.beginSubmission(sourceSessionId, "send")) return;
      const sourceDeliveryMode = modeOverride ?? deliveryMode;
      const sourceSendOwner = sendOwner;
      const sourceRoute = sendRouteKey;
      const sourceEpoch = sendEpochRef.current;
      const sourceOwnerDocument = composerStackRef.current?.ownerDocument;
      const sourceOwnerWindow = sourceOwnerDocument?.defaultView;
      if (sourceEpoch === undefined || sourceOwnerDocument === undefined || sourceOwnerWindow === null || sourceOwnerWindow === undefined) {
        finishSubmission(sourceSessionId, "send", sourceGuard);
        return;
      }
      const requestController = new AbortController();
      const flight = { owner: sourceSendOwner, controller: requestController };
      applicationCommandFlightRef.current = flight;
      const retire = (): void => requestController.abort();
      sourceOwnerWindow.addEventListener("pagehide", retire);
      setSubmissionKind("send");
      runAction(`objective-command:${sourceSessionId}`, async () => {
        let handedOffToRuntime = false;
        const draftOwnerIsCurrent = (): boolean => {
          const current = sendStateRef.current;
          return sourceEpoch === sendEpochRef.current
            && operationGuardRef.current === sourceGuard
            && sourceGuard.ownsActivation(owner)
            && current.owner === sourceSendOwner
            && !current.readOnly
            && current.connected
            && current.goalSupported
            && current.route === sourceRoute
            && sourceOwnerDocument.defaultView === sourceOwnerWindow
            && composerStackRef.current?.ownerDocument === sourceOwnerDocument
            && composerStackRef.current?.isConnected === true;
        };
        const ownerIsCurrent = (): boolean => !requestController.signal.aborted && draftOwnerIsCurrent();
        const clearInvocation = (): void => {
          if (!draftOwnerIsCurrent() || !sourceGuard.consumeUnchangedDraft(owner)
            || !sourceDraftStillClearable(sourceSessionId, owner)) return;
          resetHistoryNavigation();
          closePalette();
          editorRevisionRef.current += 1;
          const clearedDocument = emptyComposerDocument();
          editorDocumentRef.current = clearedDocument;
          textRef.current = "";
          mentionsRef.current = [];
          setEditorDocument(clearedDocument);
          setText("");
          setMentions([]);
          replaceInlineMentionRanges([]);
          setExtraDirectoryIds(undefined);
          setAttachmentError(undefined);
          requestComposerFrame(() => richEditorRef.current?.focus());
          void enqueueDraftSave(draftSaveChainRef, sourceControllerRef, sourceSessionId, {
            text: "",
            editorDocument: clearedDocument,
            deliveryMode: sourceDeliveryMode,
            mentions: [],
            attachments: []
          }).catch(() => undefined);
        };
        try {
          if (!ownerIsCurrent() || !sourceGuard.draftUnchanged(owner)) throw new Error(t("composer.inputUnavailable"));
          const currentCommands = await sourceController.listCommands(sourceSessionId, requestController.signal);
          if (!ownerIsCurrent() || !sourceGuard.draftUnchanged(owner)) throw new Error(t("composer.inputUnavailable"));
          if (runtimeCommandOwnsApplicationCommand(currentCommands, "goal")) {
            handedOffToRuntime = true;
            finishSubmission(sourceSessionId, "send", sourceGuard);
            sendDraft(sourceDeliveryMode, draftDocument, "goal", sourceController);
            return;
          }
          if (
            attachments.length > 0
            || browserComments.length > 0
            || mentions.length > 0
            || selectionQuotes.length > 0
            || (extraDirectoryIds?.length ?? 0) > 0
            || !composerDocumentIsPlainTextInvocation(draftDocument)
          ) throw new Error(t("composer.inputUnavailable"));

          if (builtInCommand.action === "open") {
            if (!ownerIsCurrent() || onOpenObjective === undefined) throw new Error(t("composer.inputUnavailable"));
            onOpenObjective(clearInvocation);
            return;
          }
          if (builtInCommand.action === "set") {
            await sourceController.setObjective(
              sourceSessionId,
              session.generation,
              builtInCommand.text ?? "",
              undefined,
              requestController.signal
            );
          } else {
            const currentObjective = await sourceController.getObjective(sourceSessionId, requestController.signal);
            if (!ownerIsCurrent() || !sourceGuard.draftUnchanged(owner)) throw new Error(t("composer.inputUnavailable"));
            if (currentObjective !== undefined) {
              if (currentObjective.sessionGeneration !== session.generation) throw new Error(t("composer.inputUnavailable"));
              await sourceController.clearObjective(currentObjective, requestController.signal);
            }
          }
          if (!ownerIsCurrent()) return;
          clearInvocation();
        } catch (error) {
          if (!ownerIsCurrent()) return;
          throw error;
        } finally {
          sourceOwnerWindow.removeEventListener("pagehide", retire);
          if (applicationCommandFlightRef.current === flight) applicationCommandFlightRef.current = undefined;
          if (!handedOffToRuntime) finishSubmission(sourceSessionId, "send", sourceGuard);
        }
      });
      return;
    }
    if (builtInCommand?.kind === "learn") {
      const sourceSessionId = session.id;
      const owner = sourceGuard.capture(sourceSessionId);
      if (!sourceGuard.beginSubmission(sourceSessionId, "send")) return;
      const sourceDeliveryMode = modeOverride ?? deliveryMode;
      const sourceSendOwner = sendOwner;
      const sourceRoute = sendRouteKey;
      const sourceEpoch = sendEpochRef.current;
      const sourceOwnerDocument = composerStackRef.current?.ownerDocument;
      const sourceOwnerWindow = sourceOwnerDocument?.defaultView;
      if (sourceEpoch === undefined || sourceOwnerDocument === undefined || sourceOwnerWindow === null || sourceOwnerWindow === undefined) {
        finishSubmission(sourceSessionId, "send", sourceGuard);
        return;
      }
      const requestController = new AbortController();
      const flight = { owner: sourceSendOwner, controller: requestController };
      applicationCommandFlightRef.current = flight;
      const retire = (): void => requestController.abort();
      sourceOwnerWindow.addEventListener("pagehide", retire);
      setSubmissionKind("send");
      runAction(`learn-command:${sourceSessionId}`, async () => {
        let handedOffToRuntime = false;
        const ownerIsCurrent = (): boolean => {
          const current = sendStateRef.current;
          return !requestController.signal.aborted
            && sourceEpoch === sendEpochRef.current
            && operationGuardRef.current === sourceGuard
            && sourceGuard.ownsActivation(owner)
            && current.owner === sourceSendOwner
            && !current.readOnly
            && current.connected
            && current.learnSupported
            && current.route === sourceRoute
            && sourceOwnerDocument.defaultView === sourceOwnerWindow
            && composerStackRef.current?.ownerDocument === sourceOwnerDocument
            && composerStackRef.current?.isConnected === true;
        };
        try {
          if (!ownerIsCurrent() || !sourceGuard.draftUnchanged(owner)) throw new Error(t("composer.inputUnavailable"));
          const currentCommands = await sourceController.listCommands(sourceSessionId, requestController.signal);
          if (!ownerIsCurrent() || !sourceGuard.draftUnchanged(owner)) throw new Error(t("composer.inputUnavailable"));
          if (runtimeCommandOwnsApplicationCommand(currentCommands, "learn")) {
            handedOffToRuntime = true;
            finishSubmission(sourceSessionId, "send", sourceGuard);
            sendDraft(sourceDeliveryMode, draftDocument, "learn", sourceController);
            return;
          }
          if (
            attachments.length > 0
            || browserComments.length > 0
            || mentions.length > 0
            || selectionQuotes.length > 0
            || (extraDirectoryIds?.length ?? 0) > 0
            || !composerDocumentIsPlainTextInvocation(draftDocument)
          ) throw new Error(t("composer.inputUnavailable"));
          if (/^hub:/iu.test(builtInCommand.instruction)) {
            throw new Error("Learning from a Skill hub command is not available here.");
          }

          const startedRun = await sourceController.startSkillLearning({
            requestId: randomUuid(),
            targetId: session.targetId,
            instruction: builtInCommand.instruction,
            ...(builtInCommand.instruction === "" ? { sourceSessionId } : {})
          }, requestController.signal);
          if (!ownerIsCurrent()) return;
          const run = requireStartedSkillLearningRun(startedRun, {
            backendId: session.backendId,
            targetId: session.targetId,
            source: builtInCommand.instruction === ""
              ? { kind: "session", sessionId: sourceSessionId }
              : { kind: "text" }
          });

          if (sourceGuard.consumeUnchangedDraft(owner) && sourceDraftStillClearable(sourceSessionId, owner)) {
            resetHistoryNavigation();
            closePalette();
            editorRevisionRef.current += 1;
            const clearedDocument = emptyComposerDocument();
            editorDocumentRef.current = clearedDocument;
            textRef.current = "";
            mentionsRef.current = [];
            setEditorDocument(clearedDocument);
            setText("");
            setMentions([]);
            replaceInlineMentionRanges([]);
            setExtraDirectoryIds(undefined);
            setAttachmentError(undefined);
            requestComposerFrame(() => richEditorRef.current?.focus());
            await enqueueDraftSave(draftSaveChainRef, sourceControllerRef, sourceSessionId, {
              text: "",
              editorDocument: clearedDocument,
              deliveryMode: sourceDeliveryMode,
              mentions: [],
              attachments: []
            });
          } else {
            flushPendingDraftSave(sourceOwnerKey);
            await pendingComposerDraftSave(sourceServerId, sourceProfileId, sourceSessionId);
          }
          if (!ownerIsCurrent()) return;
          sourceController.navigate({ kind: "session", sessionId: run.distillationSessionId });
        } catch (error) {
          // A retired Composer cannot publish an old request failure into the
          // next task's global action surface.
          if (!ownerIsCurrent()) return;
          throw error;
        } finally {
          sourceOwnerWindow.removeEventListener("pagehide", retire);
          if (applicationCommandFlightRef.current === flight) applicationCommandFlightRef.current = undefined;
          if (!handedOffToRuntime) finishSubmission(sourceSessionId, "send", sourceGuard);
        }
      });
      return;
    }
    if (builtInCommand?.kind === "userShell") {
      if (builtInCommand.command.length === 0) {
        runAction(`user-shell-usage:${session.id}`, async () => {
          throw new Error("Usage: /cmd <workspace shell command>");
        });
        return;
      }
      if (attachments.length > 0 || selectionQuotes.length > 0 || mentions.length > 0) return;
      const sourceSessionId = session.id;
      const owner = sourceGuard.capture(sourceSessionId);
      if (!sourceGuard.beginSubmission(sourceSessionId, "bash")) return;
      promptRecommendationStore.dismiss(sourceSessionId);
      const sourceDeliveryMode = deliveryMode;
      setSubmissionKind("bash");
      runAction(`user-shell:${sourceSessionId}`, async () => {
        try {
          await sourceController.executeUserShell(sourceSessionId, builtInCommand.command, false);
          if (operationGuardRef.current === sourceGuard && sourceGuard.ownsActivation(owner)) onLocalSend(sourceSessionId);
          if (!sourceGuard.consumeUnchangedDraft(owner)) return;
          if (!sourceDraftStillClearable(sourceSessionId, owner)) return;
          if (operationGuardRef.current === sourceGuard && sourceGuard.ownsActivation(owner)) {
            resetHistoryNavigation();
            closePalette();
            textRef.current = "";
            setText("");
            setEditorDocument(emptyComposerDocument());
            setMentions([]);
            replaceInlineMentionRanges([]);
            setExtraDirectoryIds(undefined);
            setAttachmentError(undefined);
            requestComposerFrame(() => richEditorRef.current?.focus());
          }
          await enqueueDraftSave(draftSaveChainRef, sourceControllerRef, sourceSessionId, {
            text: "",
            editorDocument: emptyComposerDocument(),
            deliveryMode: sourceDeliveryMode,
            mentions: [],
            attachments: []
          });
        } finally {
          finishSubmission(sourceSessionId, "bash", sourceGuard);
        }
      });
      return;
    }
    if (builtInCommand?.kind === "help") {
      const sourceSessionId = session.id;
      const owner = sourceGuard.capture(sourceSessionId);
      if (!sourceGuard.beginSubmission(sourceSessionId, "send")) return;
      const sourceDeliveryMode = deliveryMode;
      const retainedQuoteDocument = composerDocumentKeepingQuotes(draftDocument);
      const sourceAttachments = attachments;
      setSubmissionKind("send");
      setCommandHelpOpen(true);
      runAction(`command-help:${sourceSessionId}`, async () => {
        try {
          if (!sourceGuard.consumeUnchangedDraft(owner)) return;
          if (!sourceDraftStillClearable(sourceSessionId, owner)) return;
          if (operationGuardRef.current === sourceGuard && sourceGuard.ownsActivation(owner)) {
            resetHistoryNavigation();
            closePalette();
            textRef.current = "";
            setText("");
            setEditorDocument(retainedQuoteDocument);
            setMentions([]);
            replaceInlineMentionRanges([]);
            requestComposerFrame(() => richEditorRef.current?.focus());
          }
          await enqueueDraftSave(draftSaveChainRef, sourceControllerRef, sourceSessionId, {
            text: "",
            editorDocument: retainedQuoteDocument,
            deliveryMode: sourceDeliveryMode,
            mentions: [],
            attachments: sourceAttachments
          });
        } finally {
          finishSubmission(sourceSessionId, "send", sourceGuard);
        }
      });
      return;
    }
    if (builtInCommand?.kind === "jumpSession") {
      if (builtInCommand.sessionId.length === 0) {
        runAction(`jump-session-usage:${session.id}`, async () => {
          throw new Error("Usage: /jump-session <task ID>");
        });
        return;
      }
      const targetExists = sourceController.state.snapshot.sessions.some((candidate) =>
        candidate.id === builtInCommand.sessionId);
      if (!targetExists) {
        runAction(`jump-session-missing:${session.id}`, async () => {
          throw new Error("The requested task does not exist or is unavailable.");
        });
        return;
      }
      if (attachments.length > 0 || selectionQuotes.length > 0 || mentions.length > 0) return;
      const sourceSessionId = session.id;
      const owner = sourceGuard.capture(sourceSessionId);
      if (!sourceGuard.beginSubmission(sourceSessionId, "send")) return;
      const sourceDeliveryMode = deliveryMode;
      setSubmissionKind("send");
      runAction(`jump-session:${builtInCommand.sessionId}`, async () => {
        try {
          if (!sourceGuard.consumeUnchangedDraft(owner)) return;
          if (!sourceDraftStillClearable(sourceSessionId, owner)) return;
          await enqueueDraftSave(draftSaveChainRef, sourceControllerRef, sourceSessionId, {
            text: "",
            editorDocument: emptyComposerDocument(),
            deliveryMode: sourceDeliveryMode,
            mentions: [],
            attachments: []
          });
          if (operationGuardRef.current !== sourceGuard || !sourceGuard.ownsActivation(owner)) return;
          sourceController.navigate({ kind: "session", sessionId: builtInCommand.sessionId });
        } finally {
          finishSubmission(sourceSessionId, "send", sourceGuard);
        }
      });
      return;
    }
    if (builtInCommand?.kind === "review") {
      if (!attachmentsAllowed(attachments, attachmentPolicy)) return;
      const sourceSessionId = session.id;
      const owner = sourceGuard.capture(sourceSessionId);
      if (!sourceGuard.beginSubmission(sourceSessionId, "review")) return;
      promptRecommendationStore.dismiss(sourceSessionId);
      const sourceDeliveryMode = deliveryMode;
      const sourceAttachments = [...attachments];
      setSubmissionKind("review");
      runAction(`review:${sourceSessionId}`, async () => {
        try {
          try {
            await sourceController.startReview(sourceSessionId, builtInCommand.focus, sourceAttachments);
          } catch (error: unknown) {
            // Never expose typed Main/Service Review failures as raw
            // internal messages. The accepted=false path leaves this draft
            // and its object URLs untouched for an immediate retry.
            if (isCodedReviewDispatchFailure(error)) throw new Error(t("review.startFailed"), { cause: error });
            throw error;
          }
          if (operationGuardRef.current === sourceGuard && sourceGuard.ownsActivation(owner)) onLocalSend(sourceSessionId);
          // An accepted /review consumes exactly the invocation snapshot. If
          // the user typed while acceptance was pending, retain the new draft.
          if (!sourceGuard.consumeUnchangedDraft(owner)) return;
          if (!sourceDraftStillClearable(sourceSessionId, owner)) return;
          if (operationGuardRef.current === sourceGuard && sourceGuard.ownsActivation(owner)) {
            resetHistoryNavigation();
            closePalette();
            textRef.current = "";
            setText("");
            setEditorDocument(emptyComposerDocument());
            setMentions([]);
            replaceInlineMentionRanges([]);
            setExtraDirectoryIds(undefined);
            setAttachments((current) => {
              revokeAttachments(current);
              return [];
            });
            setAttachmentError(undefined);
            requestComposerFrame(() => richEditorRef.current?.focus());
          }
          revokeAttachments(sourceAttachments);
          await enqueueDraftSave(draftSaveChainRef, sourceControllerRef, sourceSessionId, {
            text: "",
            editorDocument: emptyComposerDocument(),
            deliveryMode: sourceDeliveryMode,
            mentions: [],
            attachments: []
          });
        } finally {
          finishSubmission(sourceSessionId, "review", sourceGuard);
        }
      });
      return;
    }
    if (builtInCommand?.kind === "sessionReset") {
      const sourceSessionId = session.id;
      const owner = sourceGuard.capture(sourceSessionId);
      if (!sourceGuard.beginSubmission(sourceSessionId, "reset")) return;
      promptRecommendationStore.dismiss(sourceSessionId);
      const sourceDeliveryMode = deliveryMode;
      const sourceAttachments = attachments;
      setSubmissionKind("reset");
      runAction(`reset-session:${sourceSessionId}`, async () => {
        try {
          await sourceController.resetSession(sourceSessionId);
          if (operationGuardRef.current === sourceGuard && sourceGuard.ownsActivation(owner)) onLocalSend(sourceSessionId);
          if (!sourceGuard.consumeUnchangedDraft(owner)) return;
          if (!sourceDraftStillClearable(sourceSessionId, owner)) return;
          if (operationGuardRef.current === sourceGuard && sourceGuard.ownsActivation(owner)) {
            resetHistoryNavigation();
            closePalette();
            textRef.current = "";
            setText("");
            setEditorDocument(emptyComposerDocument());
            setMentions([]);
            replaceInlineMentionRanges([]);
            setExtraDirectoryIds(undefined);
            setAttachments([]);
            setAttachmentError(undefined);
            requestComposerFrame(() => richEditorRef.current?.focus());
          }
          revokeAttachments(sourceAttachments);
          await enqueueDraftSave(draftSaveChainRef, sourceControllerRef, sourceSessionId, {
            text: "",
            editorDocument: emptyComposerDocument(),
            deliveryMode: sourceDeliveryMode,
            mentions: [],
            attachments: []
          });
        } finally {
          finishSubmission(sourceSessionId, "reset", sourceGuard);
        }
      });
      return;
    }
    const sourceSend = sourceController.send;
    const sourceGeneration = session.generation;
    const sourceSendOwner = sendOwner;
    const sourceRoute = sendRouteKey;
    const sourceEpoch = sendEpochRef.current;
    const sourceDeliveryMode = modeOverride ?? deliveryMode;
    if ((offline || pairedCodexReconnect) && sourceDeliveryMode === "steer") return;
    const expectedSteerRunId = sourceDeliveryMode === "steer" ? sourceController.captureNativeSteerRunId?.(session.id) : undefined;
    const draftMedia = [...attachments, ...browserComments.map((item) => item.screenshot)];
    const sourceMentions = composerMentionsFromRanges(mentionsRef.current, inlineMentionRangesRef.current);
    const sourceMentionRanges = [...inlineMentionRangesRef.current];
    if (modelRouteUnavailable || !(browserComments.length > 0 || canSend(draftText, attachments, mentions, composerDocumentQuotes(draftDocument), supportedModes, sourceDeliveryMode)) || !attachmentsAllowed(draftMedia, attachmentPolicy) || !composerMentionsAllowed(sourceMentions, mentionPolicy, resources)
      || !composerDirectoryReferencesAllowed(draftDocument, mentionPolicy.directories, workspace?.id)) return;
    const sourceSessionId = session.id;
    const owner = operationGuardRef.current.capture(sourceSessionId);
    if (!beforeCheckout && !offline && !pairedCodexReconnect && quotaChoice === undefined && sourceDeliveryMode === "prompt" && !session.activeRunId && sourceController.readTaskProviderGroupRebalance) {
      if (!sourceGuard.beginSubmission(sourceSessionId, "send")) return;
      setSubmissionKind("send");
      const request = new AbortController(), sourceDocument = composerStackRef.current?.ownerDocument;
      const flight = { owner: sourceSendOwner, controller: request }; applicationCommandFlightRef.current = flight;
      const current = () => !request.signal.aborted && composerMountedRef.current && sourceEpoch !== undefined && sendEpochRef.current === sourceEpoch
        && operationGuardRef.current === sourceGuard && sourceGuard.ownsActivation(owner) && sourceGuard.draftUnchanged(owner)
        && sendStateRef.current.owner === sourceSendOwner && sendStateRef.current.connected && !sendStateRef.current.readOnly
        && sendStateRef.current.route === sourceRoute && controllerRef.current.state.snapshot.sessions.find(item => item.id === sourceSessionId)?.generation === sourceGeneration;
      const timer = setTimeout(() => request.abort(), 120_000);
      runAction(`quota-rebalance:${sourceSessionId}`, async () => {
        let delegated = false;
        try {
          let suggestion: ProviderGroupRebalanceView | undefined;
          try { suggestion = await sourceController.readTaskProviderGroupRebalance!(sourceSessionId, sourceGeneration,
            AbortSignal.any([request.signal, AbortSignal.timeout(3500)])); } catch { /* Unavailable quota never blocks ordinary sending. */ }
          if (!current()) return;
          let choice: { readonly suggestionKey: string; readonly remember: boolean } | null | undefined = null;
          if (suggestion?.automatic) choice = { suggestionKey: suggestion.suggestionKey, remember: false };
          else if (suggestion && sourceDocument) {
            const original = suggestion;
            choice = await new Promise<{ readonly suggestionKey: string; readonly remember: boolean } | null | undefined>(resolve => {
              let finished = false;
              const finish = (action: "switch" | "stay" | "cancel", remember = false) => {
                if (finished) return; finished = true; request.signal.removeEventListener("abort", cancel);
                setRebalanceConfirmation(value => value?.finish === finish ? undefined : value);
                resolve(action === "cancel" || !current() ? undefined : action === "stay" ? null : { suggestionKey: original.suggestionKey, remember });
              };
              const cancel = () => finish("cancel");
              setRebalanceConfirmation({ owner: sourceSendOwner, suggestion: original, remember: false, finish });
              request.signal.addEventListener("abort", cancel, { once: true }); if (!current()) cancel();
            });
          }
          if (choice === undefined || !current()) return;
          finishSubmission(sourceSessionId, "send", sourceGuard);
          delegated = true;
          sendDraft(sourceDeliveryMode, draftDocument, runtimeApplicationCommand, sourceController, choice);
        } finally {
          clearTimeout(timer); request.abort();
          if (applicationCommandFlightRef.current === flight) applicationCommandFlightRef.current = undefined;
          if (!delegated) finishSubmission(sourceSessionId, "send", sourceGuard);
        }
      });
      return;
    }
    if (!operationGuardRef.current.beginSubmission(sourceSessionId, "send")) return;
    if (!offline && !operationGuardRef.current.consumeUnchangedDraft(owner)) {
      operationGuardRef.current.finishSubmission(sourceSessionId, "send");
      return;
    }
    promptRecommendationStore.dismiss(sourceSessionId);
    const sourceText = draftText.trim();
    const commandOwner = !guest && !runtimeCatalogPending && sourceText.startsWith("/")
      ? commandOwners.get(sourceText.split(/\s/u, 1)[0]!) : undefined;
    const sourceReplyQuote = partnerConversation?.replyQuote;
    const sourceTodoQuote = partnerConversation?.todoQuote;
    const clearSentTodoQuote = partnerConversation?.clearSentTodoQuote;
    const clearSentReplyQuote = partnerConversation?.clearSentReplyQuote;
    const sourceEditorDocument = draftDocument;
    const sourceAttachments = [...attachments];
    const sourceBrowserComments = [...browserComments];
    const sourceExtraDirectoryIds = extraDirectoriesSupported ? extraDirectoryIds : undefined;
    const sourceVoiceDictation = voiceDictationRef.current && sourceText.trim() !== "";
    const sourceBuiltinSkillIntent = builtinSkillIntentForText(sourceText, builtinSkillIntentRef.current);
    const sourceInput: ComposerDraft = { text: sourceText,
      ...(sourceVoiceDictation ? { voiceDictation: true } : {}),
      ...(sourceReplyQuote ? { replyQuote: sourceReplyQuote } : {}),
      ...(sourceTodoQuote ? { todoQuote: { partnerId: sourceTodoQuote.partnerId, todoId: sourceTodoQuote.todoId, revision: sourceTodoQuote.revision, title: sourceTodoQuote.title } } : {}),
      builtinSkillIntent: sourceBuiltinSkillIntent, editorDocument: sourceEditorDocument, attachments: sourceAttachments,
      browserComments: sourceBrowserComments, mentions: sourceMentions, inlineMentionRanges: sourceMentionRanges, deliveryMode: sourceDeliveryMode,
      ...(sourceExtraDirectoryIds === undefined ? {} : { extraDirectoryIds: sourceExtraDirectoryIds }) };
    const admission = { expectedGeneration: sourceGeneration, ...(expectedSteerRunId === undefined ? {} : { expectedSteerRunId }),
      ...(quotaChoice ? { providerGroupRebalance: quotaChoice } : {}) };
    const inputRecovery = sourceController.inputRecovery;
    const profile = sourceController.state.activeProfile;
    const clearedDocument = emptyComposerDocument();
    const clearEditor = () => {
      builtinSkillIntentRef.current = undefined;
      onLocalSend(sourceSessionId);
      resetHistoryNavigation();
      closePalette();
      editorRevisionRef.current += 1;
      editorDocumentRef.current = clearedDocument;
      textRef.current = "";
      attachmentsRef.current = [];
      browserCommentsRef.current = [];
      mentionsRef.current = [];
      setEditorDocument(clearedDocument);
      setText("");
      updateVoiceDictation(false);
      setDeliveryMode(undefined);
      setMentions([]);
      replaceInlineMentionRanges([]);
      setExtraDirectoryIds(undefined);
      setAttachments([]);
      setBrowserComments([]);
      setAttachmentError(undefined);
      requestComposerFrame(() => richEditorRef.current?.focus());
    };
    setSubmissionKind("send");
    if (offline && queueInput) {
      runAction(`queue-input:${sourceSessionId}`, async () => {
        const ownsDraft = () => composerMountedRef.current && sendEpochRef.current === sourceEpoch
          && operationGuardRef.current === sourceGuard && sourceGuard.ownsActivation(owner) && sourceGuard.draftUnchanged(owner);
        try {
          flushPendingDraftSave(sourceOwnerKey);
          await draftSaveChainRef.current;
          await pendingComposerDraftSave(profile?.serverId, profile?.id, sourceSessionId);
          const snap = await sourceController.readDraftSnapshot(sourceSessionId);
          if (!ownsDraft() || snap.draft && !sameObjectiveInvocationDraft(snap.draft, { ...sourceInput, deliveryMode: snap.draft.deliveryMode })) {
            throw new Error(t("composer.inputUnavailable"));
          }
          const revision = await queueInput(sourceSessionId, sourceInput, sourceGeneration, snap.revision);
          if (ownsDraft() && sourceGuard.consumeUnchangedDraft(owner)) {
            pendingDraftSaveRef.current = undefined;
            hydratedDraftRevisionRef.current = revision;
            clearEditor();
            revokeAttachments(sourceAttachments);
            revokeBrowserCommentPreviews(sourceBrowserComments);
          }
        } finally { finishSubmission(sourceSessionId, "send", sourceGuard); }
      });
      return;
    }
    const preparation = inputRecovery && Promise.all([draftSaveChainRef.current, pendingComposerDraftSave(profile?.serverId, profile?.id, sourceSessionId)])
      .then(() => inputRecovery.prepare(sourceSessionId, sourceInput, admission, true));
    const clearedOwner = operationGuardRef.current.capture(sourceSessionId);
    clearEditor();
    const clearedDraft = {
      text: "",
      editorDocument: clearedDocument,
      deliveryMode: sourceDeliveryMode,
      mentions: [],
      attachments: [],
      browserComments: []
    } satisfies ComposerDraft;
    const clearSave = enqueueDraftSave(draftSaveChainRef, sourceControllerRef, sourceSessionId, clearedDraft, undefined, preparation);

    const restoreRejectedDraft = async (): Promise<void> => {
      const ownsLiveComposer = operationGuardRef.current === sourceGuard && sourceGuard.ownsActivation(clearedOwner) && sourceEpoch !== undefined && sendEpochRef.current === sourceEpoch;
      if (!ownsLiveComposer) {
        revokeAttachments(sourceAttachments);
        revokeBrowserCommentPreviews(sourceBrowserComments);
      }
      const current: ComposerDraft = ownsLiveComposer
        ? {
            text: textRef.current,
            ...(voiceDictationRef.current && textRef.current.trim() !== "" ? { voiceDictation: true } : {}),
            builtinSkillIntent: builtinSkillIntentRef.current,
            editorDocument: editorDocumentRef.current,
            deliveryMode,
            mentions: mentionsRef.current,
            inlineMentionRanges: inlineMentionRangesRef.current,
            attachments: attachmentsRef.current,
            browserComments: browserCommentsRef.current
          } satisfies ComposerDraft
        : await sourceController.readDraft(sourceSessionId) ?? clearedDraft;
      const restoredDraft = mergeRejectedComposerDraft({
        text: sourceText,
        ...(sourceVoiceDictation ? { voiceDictation: true } : {}),
        builtinSkillIntent: sourceBuiltinSkillIntent,
        editorDocument: sourceEditorDocument, deliveryMode: sourceDeliveryMode, mentions: sourceMentions, inlineMentionRanges: sourceMentionRanges,
        attachments: sourceAttachments, browserComments: sourceBrowserComments, extraDirectoryIds: sourceExtraDirectoryIds
      }, current);
      if (ownsLiveComposer) {
        builtinSkillIntentRef.current = restoredDraft.builtinSkillIntent;
        markDraftEdited(sourceSessionId);
        editorRevisionRef.current += 1;
        editorDocumentRef.current = restoredDraft.editorDocument;
        textRef.current = restoredDraft.text;
        mentionsRef.current = restoredDraft.mentions;
        attachmentsRef.current = restoredDraft.attachments;
        browserCommentsRef.current = restoredDraft.browserComments;
        setEditorDocument(restoredDraft.editorDocument);
        setText(restoredDraft.text);
        updateVoiceDictation(restoredDraft.voiceDictation === true && restoredDraft.text.trim() !== "");
        setMentions(restoredDraft.mentions);
        replaceInlineMentionRanges(restoredDraft.inlineMentionRanges);
        setExtraDirectoryIds(restoredDraft.extraDirectoryIds);
        setAttachments(restoredDraft.attachments);
        setBrowserComments(restoredDraft.browserComments);
        requestComposerFrame(() => richEditorRef.current?.focus("end"));
      }
      await enqueueDraftSave(draftSaveChainRef, sourceControllerRef, sourceSessionId, restoredDraft);
    };

    runAction(`send:${sourceSessionId}`, async () => {
      try {
        await clearSave;
        const current = sendStateRef.current;
        if (sourceEpoch === undefined || sendEpochRef.current !== sourceEpoch || current.owner !== sourceSendOwner || current.readOnly || !current.connected || current.route !== sourceRoute || !current.supportedModes.includes(sourceDeliveryMode) || !attachmentsAllowed(draftMedia, current.attachmentPolicy) || !composerMentionsAllowed(sourceMentions, current.mentionPolicy, current.resources)
          || !composerDirectoryReferencesAllowed(sourceEditorDocument, current.mentionPolicy.directories, current.workspaceId)) throw new Error(t("composer.inputUnavailable"));
        if (preparation) await (await preparation).dispatch();
        else await sourceSend(sourceSessionId, sourceInput, admission);
        if (commandOwner && !sourceBuiltinSkillIntent) {
          void sourceController.recordExtensionSuggestionUse(commandOwner.id, commandOwner.revision,
            commandOwner.pendingRecommendation ? commandOwner.addedAt : undefined).catch(() => undefined);
        }
        if (sourceReplyQuote) clearSentReplyQuote?.(sourceReplyQuote);
        if (sourceTodoQuote) clearSentTodoQuote?.(sourceTodoQuote);
        revokeAttachments(sourceAttachments);
        revokeBrowserCommentPreviews(sourceBrowserComments);
      } catch (error) {
        await preparation?.then(value => value.cancel(), () => undefined);
        if (!pendingInputError(error)) await restoreRejectedDraft();
        else { revokeAttachments(sourceAttachments); revokeBrowserCommentPreviews(sourceBrowserComments); }
        throw error;
      } finally {
        if (operationGuardRef.current === sourceGuard) finishSubmission(sourceSessionId, "send");
        else sourceGuard.finishSubmission(sourceSessionId, "send");
      }
    });
  };

  sendDraftRef.current = sendDraft;

  const insertResolved = (item: ComposerPaletteItem): void => {
    if (composerLocked || item.mention !== undefined && !composerMentionsAllowed([item.mention], mentionPolicy, resources)) return;
    const typedActivation = commandActivationRef.current;
    if (typedActivation !== undefined) {
      const replacement = replaceComposerCommandRun(textRef.current, typedActivation, item.value);
      if (replacement === undefined) return;
      const nextDocument = replaceComposerDocumentTextRange(
        editorDocumentRef.current,
        typedActivation.from,
        typedActivation.to,
        replacement.replacement
      );
      const normalizedReplacementText = composerDocumentPlainText(plainTextToComposerDocument(replacement.text));
      if (nextDocument === undefined || composerDocumentPlainText(nextDocument) !== normalizedReplacementText) return;
      markDraftEdited(session.id);
      resetHistoryNavigation();
      const mappedRanges = remapComposerInlineMentionReplacement(
        inlineMentionRangesRef.current,
        typedActivation.from,
        typedActivation.to,
        replacement.replacement.length
      );
      editorDocumentRef.current = nextDocument;
      setEditorDocument(nextDocument);
      textRef.current = normalizedReplacementText;
      setText(normalizedReplacementText);
      const nextRanges = item.mention === undefined ? mappedRanges : [...mappedRanges, {
        mentionId: item.mention.id, from: typedActivation.from, to: typedActivation.from + item.value.length
      }];
      replaceInlineMentionRanges(nextRanges);
      const nextMentions = [...composerMentionsFromRanges(mentionsRef.current, mappedRanges),
        ...(item.mention === undefined ? [] : [item.mention])];
      mentionsRef.current = nextMentions;
      setMentions(nextMentions);
      const caret = Math.min(replacement.caret, normalizedReplacementText.length);
      lastComposerCaretRef.current = caret;
      closePalette();
      if (replacement.caret > normalizedReplacementText.length) {
        requestComposerFrame(() => richEditorRef.current?.focus("end"));
      } else {
        focusComposerAt(caret);
      }
      return;
    }
    markDraftEdited(session.id);
    resetHistoryNavigation();
    const prefix = composerDocumentIsEmpty(editorDocumentRef.current) || composerDocumentEndsWithWhitespace(editorDocumentRef.current) ? "" : " ";
    const nextDocument = appendTextToComposerDocument(editorDocumentRef.current, `${prefix}${item.value} `);
    const normalizedNextText = composerDocumentPlainText(nextDocument);
    const nextRanges = remapComposerInlineMentionRanges(textRef.current, normalizedNextText, inlineMentionRangesRef.current);
    editorDocumentRef.current = nextDocument;
    setEditorDocument(nextDocument);
    textRef.current = normalizedNextText;
    setText(normalizedNextText);
    replaceInlineMentionRanges(nextRanges);
    setMentions((current) => composerMentionsFromRanges(current, nextRanges));
    const mention = item.mention;
    if (mention !== undefined && mention.kind !== "message" && normalizedNextText.endsWith(mention.token)) {
      replaceInlineMentionRanges([...nextRanges, { mentionId: mention.id, from: normalizedNextText.length - mention.token.length, to: normalizedNextText.length }]);
      setMentions((current) => [...current.filter((candidate) => candidate.id !== mention.id), mention]);
    }
    closePalette();
    requestComposerFrame(() => richEditorRef.current?.focus());
  };

  const acceptSuggestion = (item: PluginSuggestion) => {
    if (composerLocked || effectiveBashMode || !pluginActivation || !pluginComposer.items.includes(item)) return;
    const { from, to, trigger } = pluginActivation;
    const current = trigger === "/" ? commandActivationRef.current : inlineMentionActivationRef.current;
    if (!current || current.from !== from || current.to !== to || current.query !== pluginActivation.query
      || textRef.current[from] !== trigger || composerIsComposingRef.current) return;
    const document = replaceComposerDocumentTextRange(editorDocumentRef.current, from, to, item.value);
    if (!document) return;
    const ranges = remapComposerInlineMentionReplacement(inlineMentionRangesRef.current, from, to, item.value.length);
    markDraftEdited(session.id);
    resetHistoryNavigation();
    editorRevisionRef.current += 1;
    editorDocumentRef.current = document;
    textRef.current = composerDocumentPlainText(document);
    setEditorDocument(document);
    setText(textRef.current);
    replaceInlineMentionRanges(ranges);
    setMentions(currentMentions => composerMentionsFromRanges(currentMentions, ranges));
    lastComposerCaretRef.current = from + item.value.length;
    closePalette();
    focusComposerAt(lastComposerCaretRef.current);
  };

  const insert = (item: ComposerPaletteItem): void => {
    if (item.pluginSuggestion) { acceptSuggestion(item.pluginSuggestion); return; }
    const command = item.resourceCommand;
    if (command === undefined) { insertResolved(item); return; }
    if (composerLocked || effectiveBashMode || !commandOptions.resourceMentionSupported
      || resourceCommandFlightRef.current !== undefined) return;
    const ownerDocument = composerStackRef.current?.ownerDocument;
    const ownerWindow = ownerDocument?.defaultView;
    if (!ownerDocument || !ownerWindow) return;
    const sourceOwner = sendOwner;
    const sourceGuard = operationGuardRef.current;
    const token = sourceGuard.capture(session.id);
    const sourceDocument = editorDocumentRef.current;
    const sourceText = textRef.current;
    const sourceDraft: ComposerDraft = {
      text: sourceText, editorDocument: sourceDocument, mentions: mentionsRef.current,
      inlineMentionRanges: inlineMentionRangesRef.current, deliveryMode,
      attachments: attachmentsRef.current, browserComments: browserCommentsRef.current,
      ...(extraDirectoryIds === undefined ? {} : { extraDirectoryIds })
    };
    const sourceActivation = commandActivationRef.current;
    const sourceCaret = lastComposerCaretRef.current;
    const sourcePalette = paletteRef.current;
    const sourceEpoch = sendEpochRef.current;
    const sourceController = controllerRef.current;
    const request = new AbortController();
    resourceCommandFlightRef.current = request;
    setResourceCommandPending(true);
    const retire = (): void => request.abort();
    ownerWindow.addEventListener("pagehide", retire);
    const isCurrent = (): boolean => {
      const current = resourceCommandStateRef.current;
      const capability = sendStateRef.current;
      return !request.signal.aborted && composerMountedRef.current
        && resourceCommandFlightRef.current === request && current.owner === sourceOwner
        && !current.locked && !current.bashMode && capability.connected && capability.mentionPolicy.resources
        && sendEpochRef.current === sourceEpoch && sourceEpoch !== undefined
        && operationGuardRef.current === sourceGuard && sourceGuard.ownsActivation(token) && sourceGuard.draftUnchanged(token)
        && !composerIsComposingRef.current && editorDocumentRef.current === sourceDocument && textRef.current === sourceText
        && paletteRef.current === sourcePalette && commandActivationRef.current === sourceActivation && lastComposerCaretRef.current === sourceCaret
        && composerStackRef.current?.isConnected === true && composerStackRef.current.ownerDocument === ownerDocument
        && current.commands.some(candidate => candidate.id === command.id && candidate.name === command.name
          && candidate.loaded && candidate.inputMode === "resource_mention" && candidate.resourceId === command.resourceId
          && (candidate.sessionId === undefined || candidate.sessionId === session.id));
    };
    setAttachmentError(undefined);
    flushPendingDraftSave(voiceDictionaryOwnerKey);
    void (async () => {
      await draftSaveChainRef.current;
      if (!isCurrent()) return;
      const stored = await sourceController.readDraftSnapshot(session.id);
      if (!isCurrent()) return;
      if (stored.draft === undefined || !sameObjectiveInvocationDraft(stored.draft, sourceDraft)) {
        throw new Error(t("composer.inputUnavailable"));
      }
      const catalog = await sourceController.listSessionResources(session.id, request.signal);
      if (!isCurrent()) return;
      const matches = catalog.filter(resource => resource.id === command.resourceId
        && resource.sessionId === session.id && BigInt(resource.runtimeGeneration) === session.generation
        && resource.kind === "skill");
      if (matches.length !== 1) throw new Error(t("composer.inputUnavailable"));
      const resource = matches[0]!;
      const mention: ComposerMentionDraft = {
        id: randomUuid(), kind: "resource", reference: resource.id, label: item.value, token: item.value,
        discoveredRevision: resource.discoveredRevision, resourceVersion: resource.resourceVersion,
        runtimeGeneration: resource.runtimeGeneration
      };
      if (!composerMentionsAllowed([mention], sendStateRef.current.mentionPolicy, sendStateRef.current.resources)) {
        throw new Error(t("composer.inputUnavailable"));
      }
      const from = sourceActivation?.from ?? sourceText.length;
      const to = sourceActivation?.to ?? sourceText.length;
      const replacement = sourceActivation === undefined
        ? `${sourceText.length > 0 && !/\s$/u.test(sourceText) ? " " : ""}${item.value} `
        : replaceComposerCommandRun(sourceText, sourceActivation, item.value)?.replacement;
      if (replacement === undefined) return;
      const nextDocument = replaceComposerDocumentTextRange(sourceDocument, from, to, replacement);
      if (nextDocument === undefined) return;
      const nextText = composerDocumentPlainText(nextDocument);
      const mapped = remapComposerInlineMentionReplacement(inlineMentionRangesRef.current, from, to, replacement.length);
      const start = from + (sourceActivation === undefined ? replacement.indexOf(item.value) : 0);
      const ranges = [...mapped, { mentionId: mention.id, from: start, to: start + item.value.length }].sort((a, b) => a.from - b.from);
      const nextMentions = [...composerMentionsFromRanges(mentionsRef.current, mapped), mention];
      const draft: ComposerDraft = { ...stored.draft, text: nextText, editorDocument: nextDocument, mentions: nextMentions, inlineMentionRanges: ranges };
      if (!isCurrent()) return;
      const revision = await sourceController.saveDraftIfRevision(session.id, draft, stored.revision);
      if (!isCurrent()) return;
      if (revision === undefined) throw new Error(t("composer.inputUnavailable"));
      hydratedDraftRevisionRef.current = revision;
      markDraftEdited(session.id);
      editorRevisionRef.current += 1;
      resetHistoryNavigation();
      editorDocumentRef.current = nextDocument; textRef.current = nextText; mentionsRef.current = nextMentions;
      setEditorDocument(nextDocument); setText(nextText); setMentions(nextMentions); replaceInlineMentionRanges(ranges);
      const caret = Math.min(from + replacement.length, nextText.length);
      lastComposerCaretRef.current = caret;
      closePalette(); focusComposerAt(caret);
    })().catch(error => {
      if (isCurrent()) setAttachmentError(messageOf(error));
    }).finally(() => {
      ownerWindow.removeEventListener("pagehide", retire);
      if (resourceCommandFlightRef.current === request) {
        resourceCommandFlightRef.current = undefined;
        if (composerMountedRef.current) setResourceCommandPending(false);
      }
    });
  };

  const selectInlineMention = (item: ComposerMentionCatalogItem, reference = false): void => {
    if (item.pluginSuggestion) { acceptSuggestion(item.pluginSuggestion); return; }
    if (composerLocked || item.disabled === true || !canMention) return;
    const activation = inlineMentionActivationRef.current;
    if (activation === undefined) return;
    const directoryToken = item.kind === "directory" && !reference ? composerDirectoryQueryToken(item.path, workspacePathStyle === "posix") : undefined;
    const mention = item.mention;
    if (directoryToken !== undefined ? !workspaceMentionsAvailable : mention !== undefined && !composerMentionsAllowed([mention], mentionPolicy, resources)) return;
    if (directoryToken === undefined && mention === undefined) return;
    const trailingChar = textRef.current[activation.to];
    const needsSeparator = composerMentionNeedsTrailingSeparator(trailingChar);
    const hasLeadingWhitespace = trailingChar !== undefined && /\s/u.test(trailingChar);
    const replacement = directoryToken ?? `${mention!.token}${needsSeparator ? " " : ""}`;
    const nextDocument = replaceComposerDocumentTextRange(editorDocument, activation.from, activation.to, replacement);
    if (nextDocument === undefined) return;
    markDraftEdited(session.id);
    resetHistoryNavigation();
    const nextText = composerDocumentPlainText(nextDocument);
    const mappedRanges = remapComposerInlineMentionReplacement(inlineMentionRangesRef.current, activation.from, activation.to, replacement.length);
    setEditorDocument(nextDocument);
    textRef.current = nextText;
    setText(nextText);
    if (directoryToken !== undefined) {
      replaceInlineMentionRanges(mappedRanges);
      setMentions((current) => composerMentionsFromRanges(current, mappedRanges));
      const caret = activation.from + directoryToken.length;
      lastComposerCaretRef.current = caret;
      const detected = detectComposerInlineMention(nextText, caret, mappedRanges);
      if (detected === null) {
        closePalette();
      } else {
        const nextActivation = { ...detected, source: activation.source };
        inlineMentionActivationRef.current = nextActivation;
        setInlineMentionActivation(nextActivation);
        setInlineMentionActiveIndex(0);
        setPalette("mention");
      }
      focusComposerAt(caret);
      return;
    }
    const nextRanges = [...mappedRanges, {
      mentionId: mention!.id,
      from: activation.from,
      to: activation.from + mention!.token.length
    }];
    replaceInlineMentionRanges(nextRanges);
    setMentions((current) => [
      ...composerMentionsFromRanges(current, mappedRanges).filter((candidate) => candidate.id !== mention!.id),
      mention!
    ]);
    const mentionCaret = activation.from + mention!.token.length + (needsSeparator || hasLeadingWhitespace ? 1 : 0);
    lastComposerCaretRef.current = mentionCaret;
    closePalette();
    focusComposerAt(mentionCaret);
  };

  const focusComposerAt = (offset: number): void => {
    requestComposerFrame(() => {
      richEditorRef.current?.focus();
      const root = composerStackRef.current?.querySelector<HTMLElement>(".composer-rich-editor__content") ?? null;
      setComposerCaretTextOffset(root, root?.ownerDocument.getSelection() ?? null, offset);
    });
  };
  const insertSkillRef = useRef(insert);
  insertSkillRef.current = insert;
  const insertAppTextRef = useRef<(value: string) => boolean>(() => false);
  insertAppTextRef.current = (value) => {
    if (composerLocked || effectiveBashMode) return false;
    markDraftEdited(session.id);
    resetHistoryNavigation();
    const prefix = composerDocumentIsEmpty(editorDocumentRef.current) || composerDocumentEndsWithWhitespace(editorDocumentRef.current) ? "" : " ";
    const nextDocument = appendTextToComposerDocument(editorDocumentRef.current, `${prefix}${value}`);
    const nextText = composerDocumentPlainText(nextDocument);
    const nextRanges = remapComposerInlineMentionRanges(textRef.current, nextText, inlineMentionRangesRef.current);
    const nextMentions = composerMentionsFromRanges(mentionsRef.current, nextRanges);
    editorDocumentRef.current = nextDocument;
    textRef.current = nextText;
    mentionsRef.current = nextMentions;
    setEditorDocument(nextDocument);
    setText(nextText);
    replaceInlineMentionRanges(nextRanges);
    setMentions(nextMentions);
    closePalette();
    requestComposerFrame(() => richEditorRef.current?.focus("end"));
    return true;
  };
  const receiveGamepadSkillRef = useRef<(binding: GamepadSkillBinding | AppInputSkillIdentity) => boolean>(() => false);
  receiveGamepadSkillRef.current = (binding) => {
    const source = gamepadSkillState.current;
    const ownerDocument = voiceRoot?.ownerDocument;
    const taskRoot = voiceRoot?.closest<HTMLElement>(".session-pane, .new-task-page");
    if (ownerDocument === undefined || source.locked || source.bashMode || !source.connected
      || source.serverId === undefined || source.serverId !== binding.serverId
      || ownerDocument.body.classList.contains("modal-open")
      || (taskRoot !== null && taskRoot !== undefined && currentGamepadTaskRoot(ownerDocument) !== taskRoot)) {
      setGamepadSkillError(t("settings.gamepad.skillInputUnavailable"));
      return false;
    }
    const matchingResources = source.resources.filter((resource) => resource.kind === "skill"
      && resource.id === binding.resourceId && resource.name === binding.name && resource.sessionId === session.id);
    if (matchingResources.length !== 1) {
      setGamepadSkillError(t("settings.gamepad.skillInputUnavailable"));
      return false;
    }
    if (gamepadSkillFlight.current?.owner === source.owner) return false;
    const operation = { owner: source.owner };
    gamepadSkillFlight.current = operation;
    setGamepadSkillError(undefined);
    const sourceDraftDocument = editorDocumentRef.current;
    const isCurrent = (): boolean => gamepadSkillFlight.current === operation
      && gamepadSkillState.current.owner === source.owner
      && !gamepadSkillState.current.locked && !gamepadSkillState.current.bashMode
      && gamepadSkillState.current.connected && gamepadSkillState.current.serverId === binding.serverId
      && gamepadSkillState.current.resources === source.resources
      && voiceRoot?.isConnected === true && voiceRoot.ownerDocument === ownerDocument
      && editorDocumentRef.current === sourceDraftDocument
      && !ownerDocument.body.classList.contains("modal-open")
      && (taskRoot === null || taskRoot === undefined || currentGamepadTaskRoot(ownerDocument) === taskRoot);
    void controller.listCommands(session.id).then((currentCommands) => {
      if (!isCurrent()) return;
      const matches = currentCommands.filter((command) => command.source === "skill" && command.loaded
        && command.resourceId === binding.resourceId && (command.sessionId === undefined || command.sessionId === session.id));
      const item = matches.length === 1 ? composerCommandItems(matches, {
        resourceMentionSupported: commandOptions.resourceMentionSupported
      })[0] : undefined;
      if (item === undefined) { setGamepadSkillError(t("settings.gamepad.skillInputUnavailable")); return; }
      insertSkillRef.current(item);
      setGamepadSkillError(undefined);
    }).catch(() => {
      if (isCurrent()) setGamepadSkillError(t("settings.gamepad.skillInputUnavailable"));
    }).finally(() => {
      if (gamepadSkillFlight.current === operation) gamepadSkillFlight.current = undefined;
    });
    return true;
  };
  useLayoutEffect(() => {
    if (voiceRoot === undefined) return;
    voiceRoot.dataset.gamepadSkill = "true";
    const receive = (event: Event): void => {
      if (event instanceof CustomEvent && isGamepadSkillBinding(event.detail)) receiveGamepadSkillRef.current(event.detail);
    };
    voiceRoot.addEventListener(GAMEPAD_SKILL_EVENT, receive);
    return () => {
      voiceRoot.removeEventListener(GAMEPAD_SKILL_EVENT, receive);
      delete voiceRoot.dataset.gamepadSkill;
    };
  }, [voiceRoot, sendOwner]);

  useAppInputComposerOwner(voiceRoot, sendOwner, {
    focus: (immediate) => {
      if (composerLocked) return false;
      if (immediate) {
        if (!voiceRoot || composerIsComposingRef.current || (!effectiveBashMode && supportedModes.length === 0)) return false;
        // Do not defer the actual focus past the shortcut's owner and modal checks.
        richEditorRef.current?.focus("end", { immediate: true });
        return voiceRoot.contains(voiceRoot.ownerDocument.activeElement?.closest("[data-composer-editor]") ?? null);
      }
      richEditorRef.current?.focus();
      return true;
    },
    key: (key) => {
      if (composerLocked || hydratedSession !== session.id || controller.state.connectionState !== "connected") return false;
      return richEditorRef.current?.inputKey(key) ?? false;
    },
    insertText: (value) => insertAppTextRef.current(value),
    insertSkill: (binding) => receiveGamepadSkillRef.current(binding),
    voice: {
      enabled: voice.supported && !pluginApproval && !readOnly && submissionKind === undefined && !effectiveBashMode && hydratedSession === session.id,
      isActive: voice.isActive,
      getCaptureIdentity: voice.getCaptureIdentity,
      start: voice.start,
      finish: voice.finish,
      cancel: voice.cancel
    }
  });

  const openInlineMentionPalette = (): void => {
    if (composerLocked || !canMention) return;
    if (palette === "mention") {
      closeInlineMention(true, false);
      return;
    }
    const root = composerStackRef.current?.querySelector<HTMLElement>(".composer-rich-editor__content") ?? null;
    const selectedOffset = composerCaretTextOffset(root, root?.ownerDocument.getSelection() ?? null);
    const from = Math.min(Math.max(selectedOffset ?? lastComposerCaretRef.current ?? text.length, 0), text.length);
    const activation = { from, to: from, query: "", quoted: false, source: "button" as const };
    retireTypedCommand();
    inlineMentionActivationRef.current = activation;
    setInlineMentionActivation(activation);
    setInlineMentionActiveIndex(0);
    setPalette("mention");
  };

  const openCommandMenu = (): void => {
    if (beforeCheckout) return;
    commandActivationRef.current = undefined;
    setCommandActivation(undefined);
    suppressedCommandFromRef.current = undefined;
    inlineMentionActivationRef.current = undefined;
    setInlineMentionActivation(undefined);
    setPalette("commands");
  };

  const changeDeliveryMode = (mode: DeliveryMode): void => {
    if (composerLocked || mode === deliveryMode) return;
    markDraftEdited(session.id);
    setDeliveryMode(mode);
  };

  const sessionQueue = queue.filter((item) => item.sessionId === session.id && !["completed", "cancelled"].includes(item.state));
  const visibleSessionQueue = sessionQueue.filter((item) => !isHiddenSystemQueueItem(item));
  const showQueue = !readOnly && (visibleSessionQueue.length > 0 || queueControl?.state === "paused");
  const queueExpanded = queueExpandedSessionId === session.id;
  const draftMedia = [...attachments, ...browserComments.map((item) => item.screenshot)];
  const multiline = sendShortcut === "smart" && multilineComposerDocument(editorDocument,
    voiceActive ? voiceUpdate?.session?.result?.text ?? voiceUpdate?.session?.draft?.text : "");
  const shortcutLabel = getComposerSendShortcutLabel(sendShortcut, composerPlatform, multiline);
  const matchingWorkspaceMentionIndex = workspaceMentionsAvailable && workspaceMentionIndex?.workspaceId === workspace?.id
    ? workspaceMentionIndex
    : undefined;
  const mentionReferenceOptions = {
    directory: mentionPolicy.directories,
    lineRange: mentionPolicy.lineRanges,
    directoryLabel: t("composer.referenceDirectory"),
    startLineLabel: t("composer.referenceStartLine"),
    endLineLabel: t("composer.referenceEndLine"),
    lineRangeLabel: t("composer.referenceLines")
  };
  const mentionCatalogItems = useMemo(
    () => composerMentionCatalog(
      workspaceMentionsAvailable ? workspace?.entries ?? [] : [],
      workspace?.id,
      mentionPolicy.resources ? resources : [],
      matchingWorkspaceMentionIndex?.paths ?? [],
      mentionPolicy.artifacts ? artifacts ?? [] : [],
      mentionPolicy.sessions ? sessions ?? [] : [],
      controller.state.snapshot.sessions,
      workspacePathStyle
    ).filter((item) => item.kind !== "file" || mentionPolicy.files),
    [controller.state.snapshot.sessions, matchingWorkspaceMentionIndex?.paths, resources, artifacts, sessions, mentionPolicy, workspaceMentionsAvailable, workspace?.entries, workspace?.id, workspacePathStyle]
  );
  const knownWorkspacePaths = useMemo(() => workspace === undefined
    ? []
    : [...new Set([
        ...workspaceEntryPaths(workspace.entries),
        ...(matchingWorkspaceMentionIndex?.paths ?? [])
      ])], [matchingWorkspaceMentionIndex?.paths, workspace]);
  const directoryPasteWorkspaceId = trustedLocalWorkspace && mentionPolicy.directories
    && mentionCapability?.options.includes("workspace_directory_local") ? workspace?.id : undefined;
  const directoryPaste = useMemo(() => directoryPasteWorkspaceId === undefined ? undefined : {
    workspaceId: directoryPasteWorkspaceId,
    listEntries: (parent: string) => controllerRef.current.listWorkspaceEntries(directoryPasteWorkspaceId, parent, { includeHidden: true })
  }, [directoryPasteWorkspaceId, sendOwner, workspace?.serverPath]);
  const mentionProviderState = useMemo<ComposerMentionProviderState>(
    () => matchingWorkspaceMentionIndex?.status === "loading"
      ? {
          kind: "loading",
          items: mentionCatalogItems,
          truncated: matchingWorkspaceMentionIndex.truncated
        }
      : matchingWorkspaceMentionIndex?.status === "error"
        ? {
            kind: "error",
            message: matchingWorkspaceMentionIndex.error ?? t("composer.mentionLoadFailed"),
            items: mentionCatalogItems,
            truncated: matchingWorkspaceMentionIndex.truncated
          }
        : {
            kind: "ready",
            items: mentionCatalogItems,
            truncated: matchingWorkspaceMentionIndex?.truncated ?? false
          },
    [matchingWorkspaceMentionIndex, mentionCatalogItems, t]
  );
  const mentionResults = useMemo(
    () => {
      const results = resolveComposerMentionResults(mentionProviderState, inlineMentionActivation?.query ?? "", undefined, workspacePathStyle);
      if (pluginActivation?.trigger !== "@" || !pluginComposer.items.length) return results;
      const pluginItems = pluginComposer.items.map((item): ComposerMentionCatalogItem => ({
        id: item.id, name: item.label, kind: "completion", path: "", meta: item.meta, pluginSuggestion: item
      }));
      return { ...results, items: [...results.items, ...pluginItems] };
    },
    [inlineMentionActivation?.query, mentionProviderState, workspacePathStyle, pluginActivation?.trigger, pluginComposer.items]
  );

  useEffect(() => {
    const current = mentionResults.items[inlineMentionActiveIndex];
    if (current !== undefined && current.disabled !== true) return;
    setInlineMentionActiveIndex(firstEnabledComposerMentionIndex(mentionResults.items));
  }, [inlineMentionActiveIndex, mentionResults.items]);

  const typedCommandItems = commandActivation === undefined
    ? []
    : [...filterComposerPaletteItems(availableCommandItems, commandActivation.query),
      ...(pluginActivation?.trigger === "/" ? pluginComposer.items.map(item => ({ ...item, pluginSuggestion: item })) : [])];
  const selectedCommandIndex = typedCommandItems.length > 0
    ? Math.min(commandActiveIndex, typedCommandItems.length - 1)
    : 0;

  useEffect(() => {
    if (typedCommandItems.length === 0) {
      if (commandActiveIndex !== 0) setCommandActiveIndex(0);
      return;
    }
    if (commandActiveIndex >= typedCommandItems.length) setCommandActiveIndex(typedCommandItems.length - 1);
  }, [commandActiveIndex, typedCommandItems.length]);

  const captureInlineMentionKey = (event: KeyboardEvent): boolean => {
    if (palette !== "mention" || inlineMentionActivationRef.current === undefined || event.isComposing) return false;
    if (event.altKey || event.ctrlKey || event.metaKey || (event.key === "Tab" && event.shiftKey)) return false;
    const intent = resolveComposerInlineMentionKey(event.key, inlineMentionActiveIndex, mentionResults.items);
    if (intent === null) return false;
    event.preventDefault();
    if (intent.kind === "close") {
      closeInlineMention(true, true);
      return true;
    }
    if (intent.kind === "move") {
      setInlineMentionActiveIndex(intent.index);
      return true;
    }
    const selected = mentionResults.items[intent.index];
    if (selected !== undefined && selected.disabled !== true) selectInlineMention(selected);
    return true;
  };

  const captureTypedCommandKey = (event: KeyboardEvent): boolean => {
    if (palette !== "commands" || commandActivationRef.current === undefined || event.isComposing) return false;
    if (event.altKey || event.ctrlKey || event.metaKey || (event.key === "Tab" && event.shiftKey)) return false;
    if (typedCommandItems.length === 0 && (event.key === "Enter" || event.key === "Tab")) {
      event.preventDefault();
      return true;
    }
    const intent = resolveComposerPaletteKey(event.key, selectedCommandIndex, typedCommandItems.length);
    if (intent === null) return false;
    event.preventDefault();
    if (intent.kind === "close") {
      closeTypedCommand(true, true);
    } else if (intent.kind === "move") {
      setCommandActiveIndex(intent.index);
    } else {
      const selected = typedCommandItems[intent.index];
      if (selected !== undefined) insert(selected);
    }
    return true;
  };
  const promptRecommendationSetting = controller.state.snapshot.settings.promptRecommendation;
  const recommendationEligible = shouldShowPromptRecommendation({
    enabled: promptRecommendationSetting.enabled,
    available: promptRecommendationSetting.available,
    hydrated: hydratedSession === session.id,
    readOnly,
    locked: composerLocked,
    bashMode: effectiveBashMode,
    paletteOpen: palette !== undefined,
    documentEmpty: composerDocumentIsEmpty(editorDocument),
    hasAttachments: attachments.length > 0 || browserComments.length > 0,
    hasMentions: mentions.length > 0,
    hasSelectionQuotes: selectionQuotes.length > 0,
    hasUnfinishedQueue: sessionQueue.some((item) => item.state !== "failed"),
    queuePaused: queueControl?.state === "paused"
  });
  const promptRecommendation = useMemo(() => promptRecommendationStore.recommendation(
    session.id,
    session.generation,
    session.updatedAt
  ), [promptRecommendationRevision, session.generation, session.id, session.updatedAt]);
  const recommendationVisible = recommendationEligible ? promptRecommendation : undefined;
  const commandDraft = beforeCheckout ? undefined : composerBuiltInCommand(text, commandOptions);
  const personalDraft = commandDraft?.kind === "personalDevelopment";
  const canQueueInput = offlineOrdinaryTask && !commandDraft && deliveryMode !== "steer"
    && controller.inputRecovery?.canQueue?.(session.id, session.generation) === true;
  const draftCanSend = personalDraft || !snapshotInputBlocked && !modelRouteUnavailable && (recommendationVisible !== undefined
    || browserComments.length > 0
    || canSend(text, attachments, mentions, selectionQuotes, supportedModes, deliveryMode))
    && attachmentsAllowed(draftMedia, attachmentPolicy)
    && directoryReferencesAllowed && composerMentionsAllowed(composerMentionsFromRanges(mentions, inlineMentionRanges), mentionPolicy, resources);
  const mainSlotIsStop = !offline && canStop && !voiceActive && (!draftCanSend || submissionKind === "send");
  const showSecondaryStop = !offline && canStop && draftCanSend && submissionKind !== "send";
  const showRunningDelivery = turnRunning && enterOptions.alternateOnModifier && draftCanSend && !personalDraft && !composerLocked && !effectiveBashMode && !runtimeCatalogPending
    && !mainSlotIsStop && controller.state.connectionState === "connected" && canSend(text, draftMedia, mentions, selectionQuotes, supportedModes, deliveryMode);

  useEffect(() => {
    if (!recommendationEligible) return;
    promptRecommendationStore.request(
      session.id,
      session.generation,
      session.updatedAt,
      (fence, signal) => controller.predictNextPrompt(fence.sessionId, fence.updatedAt, fence.generation, signal)
    );
  }, [controller, promptRecommendationRevision, recommendationEligible, session.generation, session.id, session.updatedAt]);

  useEffect(() => {
    if (
      !readOnly &&
      attachments.length === 0 &&
      browserComments.length === 0 &&
      mentions.length === 0 &&
      selectionQuotes.length === 0
    ) return;
    promptRecommendationStore.dismiss(session.id);
  }, [attachments.length, browserComments.length, mentions.length, promptRecommendationRevision, readOnly, selectionQuotes.length, session.id]);

  useEffect(() => {
    if (!queueExpanded) return;
    const root = composerStackRef.current;
    const ownerDocument = root?.ownerDocument;
    if (root === null || ownerDocument === undefined) return;
    const collapseOnOutsidePointer = (event: MouseEvent): void => {
      if (event.composedPath().includes(root)) return;
      setQueueExpandedSessionId(undefined);
    };
    ownerDocument.addEventListener("mousedown", collapseOnOutsidePointer, true);
    return () => ownerDocument.removeEventListener("mousedown", collapseOnOutsidePointer, true);
  }, [queueExpanded, voiceRoot?.ownerDocument]);

  const paletteInAddMenu = palette === "add"
    || (palette === "commands" && commandActivation === undefined)
    || (palette === "mention" && inlineMentionActivation?.source === "button");

  useGamepadActions(voiceRoot, sendOwner, "composer", {
    submit: () => {
      if (readOnly || controller.state.connectionState !== "connected" && !canQueueInput || effectiveBashMode) return;
      if (voiceActive) { if (canFinishVoiceSend) finishVoiceAndSend(); }
      else if (!composerLocked && draftCanSend) sendDraft();
    },
    "add-photos": () => openAttachmentPicker("images", true),
    "add-files": () => openAttachmentPicker("files", true),
    "open-commands": () => {
      if (!composerLocked && !effectiveBashMode && controller.state.connectionState === "connected") {
        openCommandMenu();
      }
    }
  });

  return (
    <div className="composer-region">
      {runningStatus}
      <div
        ref={bindComposer}
        className={cx("composer-stack", showQueue && "composer-stack--with-queue")}
        onBlurCapture={(event) => {
          const target = ownedEventElement(event.target, event.currentTarget.ownerDocument);
          if (target !== null && target.closest(".composer-rich-editor__content") !== null) flushPendingDraftSave(voiceDictionaryOwnerKey);
        }}
        onKeyDownCapture={(event) => {
          const eventTarget = ownedEventElement(event.target, event.currentTarget.ownerDocument);
          if (event.key === "Escape" && eventTarget !== null && eventTarget.closest(".queue-strip__editor") !== null) return;
          if (!event.defaultPrevented && !event.nativeEvent.isComposing && event.key === "Escape" && (voiceActive || voiceUpdate?.state === "error")) {
            event.preventDefault();
            event.stopPropagation();
            cancelVoiceInput();
            return;
          }
          if (!event.nativeEvent.isComposing && event.key === "Escape" && palette === "commands" && commandActivationRef.current !== undefined) {
            event.preventDefault();
            event.stopPropagation();
            closeTypedCommand(true, true);
            return;
          }
          if (event.key === "Escape" && palette === "mention" && inlineMentionActivationRef.current !== undefined) {
            event.preventDefault();
            event.stopPropagation();
            closeInlineMention(true, true);
            return;
          }
          const intent = resolveComposerEscapeIntent({
            key: event.key,
            repeat: event.repeat,
            isComposing: event.nativeEvent.isComposing,
            paletteTarget: eventTarget !== null && eventTarget.closest(".composer-palette") !== null
          }, {
            queueExpanded,
            canStopRun: canStop,
            shellRunning: !readOnly && effectiveBashMode && submissionKind === "bash",
            shellMode: !readOnly && effectiveBashMode
          });
          if (intent === null) return;
          event.preventDefault();
          event.stopPropagation();
          if (intent === "collapseQueue") {
            setQueueExpandedSessionId(undefined);
          } else if (intent === "stopRun") {
            onStop?.();
          } else if (intent === "stopShell") {
            runAction(`user-shell-abort:${session.id}`, () => controller.abortUserShell(session.id));
          } else {
            const retained = composerDocumentKeepingQuotes(editorDocument);
            if (text.length > 0 || mentions.length > 0) markDraftEdited(session.id);
            setEditorDocument(retained);
            textRef.current = "";
            setText("");
            setMentions([]);
            replaceInlineMentionRanges([]);
            setBashMode(false);
          }
        }}
      >
      {!guest && !readOnly && controller.inputRecovery && <TaskInputDelivery recovery={controller.inputRecovery} sessionId={session.id}
        ordinary={!partnerPresentation && session.ordinaryInputRecovery === true} t={t} />}
      {showQueue && <QueueStrip sessionId={session.id} items={sessionQueue} control={queueControl} supportedDispositions={queueDispositions}
        partnerOwnerKey={partnerConversation?.kind === "partner" && partnerConversation.confirmed ? partnerConversation.ownerKey : undefined}
        steerSupported={supportedModes.includes("steer")} attachmentPolicy={attachmentPolicy} controller={controller} runAction={runAction} t={t}
        directoryWorkspace={trustedLocalWorkspace && !partnerPresentation && session.automationOrigin === undefined
          && session.derivationOrigin?.sideChat !== true && mentionCapability?.options.includes("workspace_directory_queue_edit") ? workspace : undefined}
        expanded={queueExpanded} onExpandedChange={(expanded) => setQueueExpandedSessionId(expanded ? session.id : undefined)} actionsRef={queueActionsRef} />}
      <div
        className={cx("composer", dragging && "is-dragging", effectiveBashMode && "composer--bash")}
        aria-busy={submissionKind !== undefined || hydratedSession === undefined || !!runtimeCatalogPending && !offline}
        aria-disabled={readOnly}
        onMouseDown={(event) => {
          if (event.button !== 0) return;
          const editorDom = event.currentTarget.querySelector("[data-composer-editor='true']");
          if (!isComposerBlankPointerTarget(event.target, event.currentTarget, editorDom, event)) return;
          event.preventDefault();
          richEditorRef.current?.focusFromBlankSurface();
        }}
        onDragEnter={(event) => {
          preventDrag(event);
          if (updateInternalDrop(event.dataTransfer, event.clientX, event.clientY)) event.dataTransfer.dropEffect = composerLocked || effectiveBashMode ? "none" : "copy";
          else if (!composerLocked) setDragging(true);
        }}
        onDragOver={(event) => {
          preventDrag(event);
          if (updateInternalDrop(event.dataTransfer, event.clientX, event.clientY)) event.dataTransfer.dropEffect = composerLocked || effectiveBashMode ? "none" : "copy";
        }}
        onDragLeave={(event) => {
          if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
          setDragging(false);
          richEditorRef.current?.routeReferenceDrop({ kind: "cancel" });
        }}
        onDragEnd={() => {
          setDragging(false);
          richEditorRef.current?.routeReferenceDrop({ kind: "cancel" });
        }}
        onDrop={(event) => {
          preventDrag(event);
          setDragging(false);
          if (consumeInternalDrop(event.dataTransfer, event.clientX, event.clientY)) return;
          if (!effectiveBashMode && !composerLocked) addUserFiles(event.dataTransfer.files);
        }}
      >
        {partnerConversation?.todoQuote && <div className="composer-reference-list"><div className="composer-reference-chip"><span>{partnerConversation.todoQuote.title}</span>
          <IconButton label={t('common.close')} disabled={composerLocked} onClick={partnerConversation.clearTodoQuote}><X aria-hidden="true" /></IconButton></div></div>}
        {partnerConversation?.replyQuote && <div className="composer-reference-list"><div className="composer-reference-chip">
          <button type="button" onClick={() => partnerConversation.locateReplyQuote?.(partnerConversation.replyQuote!)}>{partnerConversation.replyQuote.excerpt || t('timeline.inputReferences')}</button>
          <IconButton label={t('common.close')} disabled={composerLocked} onClick={partnerConversation.clearReplyQuote}><X aria-hidden="true" /></IconButton>
        </div></div>}
        {!readOnly && !effectiveBashMode && <><ExtensionComposerPet t={t} /><ExtensionHostUiSlot position="composer.header" t={t} /></>}
        {pluginComposer.handlingFiles && <div className="extension-host-slot" data-position="composer.header" role="status">
          <div className="extension-host-slot__controls">{t("extensions.composer.processing")}
            <Button type="button" onClick={pluginComposer.cancel}>{t("common.cancel")}</Button></div>
        </div>}
        {dragging && !effectiveBashMode && <div className="composer__drop"><Paperclip aria-hidden="true" /><span>{t("composer.drop")}</span></div>}
        {effectiveBashMode && <div className="composer__bash-notice" role="status"><Terminal aria-hidden="true" /><div><strong>{t("composer.shell")}</strong><span>{t("composer.shellHelp")}</span>{!bashPermitted && <em>{t("composer.shellUnavailable")}</em>}{attachments.length > 0 && <em>{t("composer.shellAttachments")}</em>}</div></div>}
        {mentions.some((mention) => mention.kind === "message") && (
          <div className="composer-reference-list" aria-label={t("composer.messageReferences")}>
            {mentions.filter((mention): mention is ComposerMessageMentionDraft => mention.kind === "message").map((mention) => (
              <div className="composer-reference-chip" key={mention.id}>
                <MessageSquarePlus aria-hidden="true" />
                <span><strong>{mention.label}</strong><small>{mention.role === "user" ? t("composer.userMessageReference") : t("composer.agentMessageReference")}</small></span>
                <IconButton label={t("composer.removeMessageReference", { name: mention.label })} onClick={() => {
                  if (composerLocked) return;
                  markDraftEdited(session.id);
                  setMentions((current) => current.filter((item) => item.id !== mention.id));
                }} disabled={composerLocked}><X aria-hidden="true" /></IconButton>
              </div>
            ))}
          </div>
        )}
        {browserComments.length > 0 && (
          <details className="browser-comment-chip">
            <summary><MessageSquarePlus aria-hidden="true" /><span>{t("composer.browserComments", { count: browserComments.length })}</span><small>{t("composer.browserCommentsPreview")}</small></summary>
            <div className="browser-comment-chip__preview">
              {browserComments.map((item) => (
                <article key={item.id}>
                  {item.screenshot.previewUrl === undefined ? <ImageIcon aria-hidden="true" /> : <img src={item.screenshot.previewUrl} alt="" />}
                  <span><strong><b>{item.markerNumber}</b>{browserCommentPreviewTag(item)}</strong><small title={item.pageUrl}>{browserCommentPageLabel(item.pageUrl)}</small><p>{item.comment || t("composer.browserCommentNoText")}</p></span>
                  <IconButton label={t("composer.removeBrowserComment", { number: item.markerNumber })} disabled={composerLocked} onClick={() => {
                    if (composerLocked) return;
                    markDraftEdited(session.id);
                    revokeAttachments([item.screenshot]);
                    setBrowserComments((current) => removeBrowserCommentAndRepairChains(current, item.id));
                  }}><X aria-hidden="true" /></IconButton>
                </article>
              ))}
              <Button tone="ghost" disabled={composerLocked} onClick={() => {
                if (composerLocked) return;
                markDraftEdited(session.id);
                revokeBrowserCommentPreviews(browserComments);
                setBrowserComments([]);
              }}>{t("composer.clearBrowserComments")}</Button>
            </div>
          </details>
        )}
        {attachmentPolicy.imageMetadataOnly && (attachments.some(item => item.kind === "image") || browserComments.length > 0) && (
          <div className="composer__bash-notice" role="status"><Paperclip aria-hidden="true" /><span>{t("composer.imageMetadataOnly")}</span></div>
        )}
        {attachments.length > 0 && (
          <ComposerAttachmentTray
            ownerKey={voiceDictionaryOwnerKey}
            attachments={attachments}
            removeDisabled={composerLocked}
            documentPreviewEnabled={!guest && !partnerPresentation && (controller.state.taskSource?.kind ?? "own") === "own"}
            t={t}
            onRemove={(attachment) => {
              if (composerLocked) return;
              markDraftEdited(session.id);
              if (attachment.previewUrl !== undefined) URL.revokeObjectURL(attachment.previewUrl);
              setAttachments((current) => current.filter((item) => item.id !== attachment.id));
            }}
            onSaveImageAnnotations={attachmentPolicy.images && !effectiveBashMode ? (attachment, strokes) => {
              if (composerLocked) throw new Error(t("composer.inputUnavailable"));
              const next = editImageAttachment(attachmentsRef.current, attachment, strokes);
              if (next === attachmentsRef.current) return;
              markDraftEdited(session.id);
              attachmentsRef.current = next;
              setAttachments(next);
            } : undefined}
          />
        )}
        {snapshotInputBlocked && <p className="composer__error" role="alert"><AlertTriangle aria-hidden="true" />{t("worktreeBar.directPrompt")}</p>}
        {attachmentError !== undefined && <p className="composer__error" role="alert"><AlertTriangle aria-hidden="true" />{attachmentError}</p>}
        {gamepadSkillError !== undefined && <p className="composer__error" role="alert"><AlertTriangle aria-hidden="true" />{gamepadSkillError}</p>}
        <PromptRecommendationEditorFrame
          recommendation={recommendationVisible}
          acceptLabel="Tab"
          {...(recommendationVisible === undefined ? {} : { onAccept: () => {
            const accepted = plainTextToComposerDocument(recommendationVisible);
            markDraftEdited(session.id);
            promptRecommendationStore.dismiss(session.id);
            editorDocumentRef.current = accepted;
            setEditorDocument(accepted);
            const acceptedText = composerDocumentPlainText(accepted);
            textRef.current = acceptedText;
            setText(acceptedText);
            requestComposerFrame(() => richEditorRef.current?.focus("end"));
          } })}
        >
          <ComposerRichTextEditor
            ref={richEditorRef}
            document={editorDocument}
            editable={!composerEditorLocked}
            draftOwner={!composerLocked && !effectiveBashMode && !beforeCheckout && hydratedSession === session.id
              && !session.archived && !session.remoteWorkspace && !session.provisionalDraftId && trustedLocalWorkspace
              ? extensionDraftOwner(controller, session.id, session.generation) : undefined}
            disabled={!effectiveBashMode && supportedModes.length === 0}
            vim={{ scope: voiceDictionaryOwnerKey, suspended: effectiveBashMode || palette !== undefined, label: mode => t(`vim.${mode}`) }}
            placeholder={partnerConversation?.partner?.lifecycle === "paused" ? partnerResumeMessages(controller.state.effectiveLocale).paused : effectiveBashMode ? t("composer.shellPlaceholder") : supportedModes.length === 0 ? t("composer.inputUnavailable") : partnerConversation?.partner === undefined ? t("composer.placeholder") : t("partners.messagePlaceholder", { name: partnerConversation.partner.displayName })}
            onDocumentChange={updateDocument}
            onKeyDown={(event, activeDocument) => {
              if (hydratedSession !== session.id) return false;
              if (captureTypedCommandKey(event)) return true;
              if (captureInlineMentionKey(event)) return true;
              if (
                recommendationVisible !== undefined &&
                composerDocumentIsEmpty(activeDocument) &&
                isPromptRecommendationAcceptKey(event)
              ) {
                event.preventDefault();
                const accepted = plainTextToComposerDocument(recommendationVisible);
                markDraftEdited(session.id);
                promptRecommendationStore.dismiss(session.id);
                editorDocumentRef.current = accepted;
                setEditorDocument(accepted);
                const acceptedText = composerDocumentPlainText(accepted);
                textRef.current = acceptedText;
                setText(acceptedText);
                requestComposerFrame(() => richEditorRef.current?.focus("end"));
                return true;
              }
              if (handleHistoryNavigation(event, activeDocument)) return true;
              return handleComposerKey(event, sendShortcut, enterBehavior(activeDocument), (intent) => {
                if (offline) {
                  if (canQueueInput && intent !== "steer") sendDraft(deliveryMode);
                  return;
                }
                if (hasComposerModifier(event, composerPlatform) && event.keyCode !== 229
                  && !voiceActive && composerDocumentIsEmpty(activeDocument)
                  && attachments.length === 0 && mentions.length === 0 && browserComments.length === 0
                  && selectionQuotes.length === 0 && queueActionsRef.current?.steerSole()) return;
                const mode = intent === "steer" ? "steer" : queueDeliveryMode(turnRunning, supportedModes);
                if (mode !== undefined) sendDraft(mode);
              });
            }}
            onClipboardFiles={(files) => { if (!effectiveBashMode && !composerLocked) addUserFiles(files); }}
            pastedTextLabel={(lines) => t("composer.pastedTextChip", { lines })}
            onPastedTextOpen={setPastedTextTarget}
            workingDirectory={workspace?.serverPath}
            knownWorkspacePaths={knownWorkspacePaths}
            directoryPaste={directoryPaste}
            messageOwner={canAddWholeMessageReference && !effectiveBashMode && !composerLocked && !beforeCheckout
              && hydratedSession === session.id && controller.state.activeProfile && controller.state.connectionState === "connected"
              ? { sessionId: session.id, profileId: controller.state.activeProfile.id, serverId: controller.state.activeProfile.serverId } : undefined}
            routeController={controller}
            resolveRouteReference={(target) => resolveComposerRouteReferenceFromRuntime(() => controllerRef.current, target, t("session.unnamed"))}
          />
        </PromptRecommendationEditorFrame>
        {pairedReady && pairedNotice && <div role="status">
          {pairedLabels[pairedNotice.kind]}
          {pairedNotice.kind === "conflict" && <>
            <button type="button" onClick={() => pairedNotice.resolve("push")}>{pairedLabels.push}</button>
            <button type="button" onClick={() => pairedNotice.resolve("pull")}>{pairedLabels.pull}</button>
          </>}
        </div>}
        {voice.draftError !== undefined && <p className="composer__error" role="alert">{voice.draftError}</p>}
        {voiceUpdate?.state === "done" && voice.speakerNotice && <small role="status">{voice.speakerNotice}</small>}
        {!readOnly && <ModelSourceNotice key={JSON.stringify([voiceDictionaryOwnerKey, sendRouteKey])} controller={controller} backend={backend} selection={session.model} model={session.model} pairedCodexReconnect={pairedCodexReconnect} t={t} />}
        {!readOnly && !guest && !session.archived && session.providerReconnect && <small role="status">
          {t(session.providerReconnect.providerRestarting ? "modelPicker.providerRestarting" : "modelPicker.providerReconnecting",
            { attempt: session.providerReconnect.attempt, maximum: session.providerReconnect.maximumAttempts })}
        </small>}
        {voiceUpdate !== undefined && voiceUpdate.state !== "idle" && voiceUpdate.state !== "done" && voiceUpdate.state !== "cancelled" && (
          <VoiceInputOverlay
            state={voice.phase ?? voiceUpdate.state}
            transcript={voiceUpdate.session?.result?.text ?? voiceUpdate.session?.draft?.text ?? ""}
            error={voice.error}
            speakerNotice={voice.speakerNotice}
            stallWarning={voiceUpdate.session?.stallWarning === true}
            canUseTranscript={voiceUpdate.session?.result !== undefined && (voiceUpdate.session.failure?.transcriptKept === true || voiceUpdate.session.result.salvaged)}
            t={t}
            onStop={stopVoiceInput}
            onCancel={cancelVoiceInput}
            onRetry={retryVoiceInput}
            onRetryAudio={voice.retryAudio}
            onUseTranscript={useRetainedVoiceTranscript}
          />
        )}
        {!readOnly && !effectiveBashMode && <ExtensionHostUiSlot position="composer.toolbar" t={t} />}
        <div className="composer__toolbar">
          <div className="composer__tools">
            <input ref={fileInputRef} className="sr-only" type="file" multiple disabled={composerLocked} accept={attachmentPolicy.images && !attachmentPolicy.files ? "image/*" : undefined} onChange={(event) => consumeAttachmentPicker(event.currentTarget)} />
            {!effectiveBashMode && <div className="palette-anchor">
              <ComposerAddMenu
                open={paletteInAddMenu}
                onOpenChange={(next) => {
                  if (next) {
                    commandActivationRef.current = undefined;
                    setCommandActivation(undefined);
                    suppressedCommandFromRef.current = undefined;
                    setPalette("add");
                  } else if (paletteInAddMenu) {
                    closePalette(false);
                  }
                }}
                label={t("common.add")}
                panelLabel={palette === "mention" ? t("composer.mention") : palette === "commands" ? t("composer.commands") : t("common.add")}
                closeLabel={t("common.close")}
                disabled={composerLocked}
                disabledReason={composerLocked ? t("composer.inputUnavailable") : undefined}
                count={extraDirectoryIds?.length}
              >
                {palette === "add" && <><div className="composer-add-menu__actions" role="menu">
                  {startCapture && <button className="composer-add-menu__action" type="button" role="menuitem" onClick={() => void startCapture()}>
                    <ScanLine aria-hidden="true" /><span><strong>{t("settings.shortcuts.items.capture-region.label")}</strong><small>{t("composer.captureHere")}</small></span>
                  </button>}
                  {(attachmentPolicy.images || attachmentPolicy.files) && <button className="composer-add-menu__action" type="button" role="menuitem" onClick={() => openAttachmentPicker()}><Paperclip aria-hidden="true" /><span><strong>{t("composer.attach")}</strong><small>{t("composer.attachments")}</small></span></button>}
                  {canMention && <button className="composer-add-menu__action" type="button" role="menuitem" onClick={openInlineMentionPalette}><AtSign aria-hidden="true" /><span><strong>{t("composer.mention")}</strong><small>{t("composer.mentionCount", { count: mentionCatalogItems.filter((item) => item.disabled !== true).length })}</small></span></button>}
                  {!beforeCheckout && <button className="composer-add-menu__action" type="button" role="menuitem" onClick={openCommandMenu}><Sparkles aria-hidden="true" /><span><strong>{t("composer.commands")}</strong><small>{availableCommandItems.length}</small></span></button>}
                </div>
                {extraDirectoriesSupported && selectableExtraDirectories.length > 0 && <fieldset className="composer-add-menu__directories">
                  <legend>{t("composer.extraDirectories")}</legend>
                  {selectableExtraDirectories.map((directory) => {
                    const effective = extraDirectoryIds ?? selectableExtraDirectories.map((candidate) => candidate.id);
                    return <label key={directory.id}><CheckboxControl disabled={composerLocked} checked={effective.includes(directory.id)} onChange={(event) => {
                      markDraftEdited(session.id);
                      const current = extraDirectoryIds ?? selectableExtraDirectories.map((candidate) => candidate.id);
                      setExtraDirectoryIds(event.target.checked ? [...new Set([...current, directory.id])] : current.filter((id) => id !== directory.id));
                    }} /><span><strong>{directory.serverPath}</strong><small>{directory.access === "readWrite" ? t("projects.readWrite") : t("projects.readOnly")}</small></span></label>;
                  })}
                  <button className="composer-add-menu__directory-reset" type="button" disabled={composerLocked || extraDirectoryIds === undefined} onClick={() => { markDraftEdited(session.id); setExtraDirectoryIds(undefined); }}>{t("composer.extraDirectoriesUseDefault")}</button>
                </fieldset>}</>}
                {palette === "mention" && inlineMentionActivation !== undefined && paletteInAddMenu && <ComposerInlineMentionPanel
                  embedded
                  title={t("composer.mention")}
                  query={inlineMentionActivation.query}
                  state={mentionProviderState}
                  results={mentionResults}
                  activeIndex={inlineMentionActiveIndex}
                  labels={{ close: t("common.close"), loading: t("common.loading"), empty: t("composer.noMentions"), more: t("common.more"), retry: t("common.retry") }}
                  onActiveIndexChange={setInlineMentionActiveIndex}
                  onSelect={selectInlineMention}
                  onReference={(item) => selectInlineMention(item, true)}
                  referenceOptions={mentionReferenceOptions}
                  onClose={() => closeInlineMention(true, true)}
                  onRetry={() => setWorkspaceMentionReload((current) => current + 1)}
                />}
                {palette === "commands" && paletteInAddMenu && <ComposerPalette embedded pending={resourceCommandPending} title={t("composer.commands")} items={availableCommandItems} empty={t("composer.noCommands")} t={t} onSelect={insert} onClose={() => closePalette(true)} />}
              </ComposerAddMenu>
              {palette === "mention" && inlineMentionActivation !== undefined && !paletteInAddMenu && <ComposerInlineMentionPanel
                title={t("composer.mention")}
                query={inlineMentionActivation.query}
                state={mentionProviderState}
                results={mentionResults}
                activeIndex={inlineMentionActiveIndex}
                labels={{ close: t("common.close"), loading: t("common.loading"), empty: t("composer.noMentions"), more: t("common.more"), retry: t("common.retry") }}
                onActiveIndexChange={setInlineMentionActiveIndex}
                onSelect={selectInlineMention}
                onReference={(item) => selectInlineMention(item, true)}
                referenceOptions={mentionReferenceOptions}
                onClose={() => closeInlineMention(true, true)}
                onRetry={() => setWorkspaceMentionReload((current) => current + 1)}
              />}
              {palette === "commands" && commandActivation !== undefined && !paletteInAddMenu && <ComposerTypedCommandPalette
                title={t("composer.commands")}
                items={typedCommandItems}
                empty={t("composer.noCommands")}
                activeIndex={selectedCommandIndex}
                pending={resourceCommandPending}
                t={t}
                onActiveIndexChange={setCommandActiveIndex}
                onSelect={insert}
                onClose={() => closeTypedCommand(true, true)}
              />}
            </div>}
            {!effectiveBashMode && voice.supported && <VoiceInputButton phase={voice.phase} held={heldVoice.held} sendTargetActive={heldVoice.sendTargetActive} startedAt={voice.startedAt} ownerWindow={voice.ownerWindow} enabled={!readOnly && submissionKind === undefined && hydratedSession === session.id} buttonProps={heldVoice.buttonProps} t={t} />}
            {!effectiveBashMode && <DesktopVoiceConversationEntry controller={controller} session={session} disabled={readOnly || submissionKind !== undefined || voice.phase !== undefined && voice.phase !== "idle" || hydratedSession !== session.id} />}
            {bashCapable && <IconButton label={effectiveBashMode ? t("composer.shellExit") : t("composer.shellEnter")} disabled={composerLocked} aria-pressed={effectiveBashMode} onClick={() => { closePalette(); setBashMode((current) => !current); requestComposerFrame(() => richEditorRef.current?.focus()); }}><Terminal aria-hidden="true" /></IconButton>}
            {effectiveBashMode && <label className="composer__bash-option"><CheckboxControl checked={shellDraft?.excludeFromContext ?? bashExcluded} disabled={composerLocked || shellDraft?.prefix === "exclude"} onChange={(event) => setBashExcluded(event.target.checked)} />{t("composer.shellExclude")}</label>}
            {saved && <span className="draft-saved" role="status"><CircleCheck aria-hidden="true" />{t("composer.saved")}</span>}
          </div>
          {!effectiveBashMode && !partnerPresentation && controls}
          <div className="composer__send">
            {!effectiveBashMode && showSecondaryStop && <ComposerStopButton label={t("common.stop")} disabled={stopInFlight} onStop={onStop} />}
            {!effectiveBashMode && supportedModes.length > 1 && (
              <><SegmentedControl
                  label={t("composer.deliveryMode")}
                  value={deliveryMode}
                  options={supportedModes.map((mode) => ({ value: mode, label: deliveryLabel(mode, t), disabled: composerLocked }))}
                  onChange={changeDeliveryMode}
                /><label className="composer__mobile-delivery"><span className="sr-only">{t("composer.deliveryMode")}</span><SelectControl value={deliveryMode} disabled={composerLocked} onChange={(event) => changeDeliveryMode(event.target.value as DeliveryMode)}>{supportedModes.map((mode) => <option value={mode} key={mode}>{deliveryLabel(mode, t)}</option>)}</SelectControl></label></>
            )}
            {!effectiveBashMode && supportedModes.length === 1 && <Pill tone={deliveryMode === "steer" ? "accent" : "neutral"}>{deliveryLabel(deliveryMode, t)}</Pill>}
            {effectiveBashMode && submissionKind === "bash" && <IconButton className="send-button send-button--stop" label={t("composer.shellAbort")} onClick={() => runAction(`user-shell-abort:${session.id}`, () => controller.abortUserShell(session.id))}><CircleStop aria-hidden="true" /></IconButton>}
            {!effectiveBashMode && mainSlotIsStop && <ComposerStopButton label={t("common.stop")} disabled={stopInFlight} onStop={onStop} />}
            {showRunningDelivery && <ComposerRunningSendButton mode={deliveryMode === "steer" ? "steer" : "followUp"}
              preference={followUpDefault} shortcut={sendShortcut} multiline={multiline} platform={composerPlatform} t={t} sendRef={bindVoiceSend}
              onSend={mode => sendDraft(mode)} onChangeDefault={next => {
                const guard = operationGuardRef.current, owner = guard.capture(session.id);
                runAction("composer-follow-up-default", async () => {
                  await controller.setComposerFollowUpBehavior(next);
                  if (operationGuardRef.current === guard && guard.draftUnchanged(owner)) setDeliveryMode(undefined);
                });
              }} />}
            {!showRunningDelivery && ((!effectiveBashMode && !mainSlotIsStop) || (effectiveBashMode && submissionKind !== "bash")) && <IconButton
              buttonRef={bindVoiceSend}
              className={cx("send-button", heldVoice.sendTargetActive && "is-voice-target")}
              tooltipOpen={heldVoice.sendTargetActive ? true : undefined}
              label={voiceActive ? t(heldVoice.sendTargetActive ? "voice.releaseToSend" : "voice.finishAndSend") : effectiveBashMode ? t("composer.shellEnter")
                : offline ? t("composer.queueInputOffline") : deliveryLabel(deliveryMode, t)}
              tip={voiceActive ? t(heldVoice.sendTargetActive ? "voice.releaseToSend" : "voice.finishAndSend") : effectiveBashMode ? `${t("composer.shellEnter")} (${shortcutLabel})`
                : `${offline ? t("composer.queueInputOffline") : deliveryLabel(deliveryMode, t)} (${shortcutLabel})`}
              disabled={voiceActive ? !canFinishVoiceSend : composerLocked || runtimeCatalogPending && !offline
                || offline && !canQueueInput || (effectiveBashMode ? !bashPermitted || (shellDraft?.command.length ?? 0) === 0 || attachments.length > 0 : !draftCanSend)}
              disabledReason={runtimeCatalogPending ? t("common.loading") : composerLocked || !directoryReferencesAllowed || !composerMentionsAllowed(composerMentionsFromRanges(mentions, inlineMentionRanges), mentionPolicy, resources)
                ? t("composer.inputUnavailable")
                : effectiveBashMode && !bashPermitted
                  ? t("composer.shellUnavailable")
                  : effectiveBashMode && attachments.length > 0
                    ? t("composer.shellAttachments")
                    : effectiveBashMode
                      ? t("composer.shellPlaceholder")
                      : t("composer.placeholder")}
              onClick={() => { if (voice.isActive()) finishVoiceAndSend(); else sendDraft(); }}
            >
              {effectiveBashMode ? <Terminal aria-hidden="true" /> : deliveryMode === "steer" ? <Zap aria-hidden="true" /> : deliveryMode === "followUp" ? <Clock3 aria-hidden="true" /> : <Send aria-hidden="true" />}
            </IconButton>}
          </div>
        </div>
      </div>
      {!partnerPresentation && <div className="composer-statusbar">
        <span className="composer-statusbar__workspace" title={workspace?.serverPath}>{workspace?.serverPath ?? ""}</span>
        <SessionUsageChip
          usage={sessionUsage}
          supported={backend?.capabilities.get("context.usage")?.supported === true}
          locale={controller.state.effectiveLocale}
          t={t}
        />
        {subscriptionProvider !== undefined && taskModel !== undefined && <TaskProviderAccountUsage
          key={JSON.stringify([controller.state.activeProfile?.id, controller.state.connectionGeneration, session.id,
            session.generation.toString(), taskModel.backendId, taskModel.providerId, taskModel.modelId])}
          controller={controller} runtime={subscriptionProvider} modelId={taskModel.modelId} t={t} />}
        {controller.state.snapshot?.providers.filter(runtime => runtime.backendId === session.backendId && runtime.id === session.model?.providerId)
          .map(runtime => <ProviderAccountBalance key={`${runtime.backendId}:${runtime.id}`} controller={controller} runtime={runtime} t={t} />)}
        {!guest && !readOnly && session.remoteWorkspace === undefined && session.model?.source?.kind === "local"
          && controller.state.snapshot?.providers.filter(runtime => runtime.backendId === session.backendId && runtime.id === session.model?.providerId)
            .map(runtime => <ProviderAccountResets key={`reset:${runtime.backendId}:${runtime.id}`} controller={controller} runtime={runtime} locale={controller.state.effectiveLocale} t={t} compact />)}
        {!guest && !readOnly && !session.remoteWorkspace && controller.state.snapshot?.providers
          .filter(runtime => runtime.backendId === session.backendId && runtime.id === session.backendId && runtime.capabilities.has("provider.engine_accounts"))
          .map(runtime => <PluginEngineAccounts key={runtime.backendId} controller={controller} runtime={runtime} taskProvider={session.model?.providerId} sessionId={session.id} t={t} />)}
        <SessionContextBudget controller={controller} session={session} supported={!guest && !readOnly && backend?.capabilities.get("model.working_context")?.supported === true} t={t}>
          {sharedContextWindow => <ContextCapacityRing controller={controller} session={session} context={session.context}
            sharedContextWindow={sharedContextWindow} modelContextWindow={session.model?.contextWindow} onCompact={onCompact} onJumpToMessage={onJumpToMessage} t={t} />}
        </SessionContextBudget>
      </div>}
    </div>
    <ComposerPastedTextDialog
      target={pastedTextTarget}
      title={t("composer.pastedTextEditTitle")}
      closeLabel={t("common.close")}
      cancelLabel={t("composer.pastedTextCancelEdit")}
      saveLabel={t("composer.pastedTextSaveEdit")}
      lineLabel={(count) => t("composer.pastedTextLineCount", { count })}
      characterLabel={(count) => t("composer.pastedTextCharacterCount", { count })}
      onSave={(target, nextText) => {
        richEditorRef.current?.editPastedText(
          target.nodePosition,
          target.text,
          nextText,
          t("composer.pastedTextChip", { lines: countComposerPasteLines(nextText) })
        );
        setPastedTextTarget(undefined);
        requestComposerFrame(() => richEditorRef.current?.focus());
      }}
      onClose={() => {
        setPastedTextTarget(undefined);
        requestComposerFrame(() => richEditorRef.current?.focus());
      }}
    />
    {personalDevelopmentLaunch !== undefined && personalDevelopmentLaunch.sessionId === session.id && personalDevelopmentLaunch.owner === sendOwner && commandOptions.personalDevelopmentSupported && <PersonalDevelopmentSettings controller={controller} snapshot={controller.state.snapshot} t={t} launch={personalDevelopmentLaunch} />}
    {rebalanceConfirmation?.owner === sendOwner && (() => {
      const message = providerGroupRebalanceMessages(controller.state.effectiveLocale, rebalanceConfirmation.suggestion.fromLabel, rebalanceConfirmation.suggestion.toLabel);
      return <Modal open title={message.title} ownerDocument={composerStackRef.current?.ownerDocument} dialogRole="alertdialog"
        onClose={() => rebalanceConfirmation.finish("cancel")} closeLabel={message.cancel} size="small">
        <p>{message.body}</p><label><CheckboxControl checked={rebalanceConfirmation.remember}
          onChange={event => setRebalanceConfirmation(value => value ? { ...value, remember: event.target.checked } : value)} />{message.remember}</label>
        <div className="modal-actions"><Button tone="ghost" onClick={() => rebalanceConfirmation.finish("cancel")}>{message.cancel}</Button>
          <Button tone="ghost" onClick={() => rebalanceConfirmation.finish("stay")}>{message.keep}</Button>
          <Button tone="primary" onClick={() => rebalanceConfirmation.finish("switch", rebalanceConfirmation.remember)}>{message.switchAndSend}</Button></div>
      </Modal>;
    })()}
    <Modal
      open={commandHelpOpen}
      title={t("composer.commands")}
      onClose={() => setCommandHelpOpen(false)}
      closeLabel={t("common.close")}
      size="medium"
      showClose
    >
      <div className="settings-list" aria-label={t("composer.commands")}>
        {availableCommandItems.map((item) => (
          <article key={item.id}>
            <div><span><strong>{item.label}</strong><small>{item.meta}</small></span></div>
          </article>
        ))}
      </div>
    </Modal>
    </div>
  );
}

function ComposerStopButton({ label, disabled, onStop }: { readonly label: string; readonly disabled: boolean; readonly onStop?: () => void }): JSX.Element {
  return <IconButton className="send-button send-button--stop" label={label} disabled={disabled} disabledReason={disabled ? label : undefined} onClick={onStop}><CircleStop aria-hidden="true" /></IconButton>;
}

function isCodedReviewDispatchFailure(error: unknown): boolean {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && typeof error.code === "string"
    && error.code.length > 0;
}

function ComposerTypedCommandPalette({ title, items, empty, activeIndex, pending, t, onActiveIndexChange, onSelect, onClose }: {
  readonly title: string;
  readonly items: readonly ComposerPaletteItem[];
  readonly empty: string;
  readonly activeIndex: number;
  readonly pending: boolean;
  readonly t: Translator;
  readonly onActiveIndexChange: (index: number) => void;
  readonly onSelect: (item: ComposerPaletteItem) => void;
  readonly onClose: () => void;
}): JSX.Element {
  const listId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const activeOptionId = items.length > 0 ? `${listId}-option-${activeIndex}` : undefined;

  useEffect(() => {
    if (activeOptionId === undefined) return;
    rootRef.current?.ownerDocument.getElementById(activeOptionId)?.scrollIntoView?.({ block: "nearest" });
  }, [activeOptionId]);

  return (
    <div ref={rootRef} className="composer-palette" role="dialog" aria-label={title} data-composer-typed-command-palette="true">
      <header><strong>{title}</strong><IconButton label={t("common.close")} onClick={onClose}><X aria-hidden="true" /></IconButton></header>
      <div id={listId} className="composer-palette__list" role="listbox" aria-busy={pending} aria-label={title} aria-activedescendant={activeOptionId}>
        {items.map((item, index) => <button
          id={`${listId}-option-${index}`}
          type="button"
          role="option"
          aria-selected={index === activeIndex}
          disabled={pending && item.resourceCommand !== undefined}
          tabIndex={-1}
          key={item.id}
          onMouseMove={() => onActiveIndexChange(index)}
          onClick={() => onSelect(item)}
        ><span>{item.label}</span><small>{item.meta}</small></button>)}
        {items.length === 0 && <p>{empty}</p>}
      </div>
    </div>
  );
}


function ComposerPalette({ title, items, empty, t, onSelect, onClose, embedded = false, pending = false }: { readonly title: string; readonly items: readonly ComposerPaletteItem[]; readonly empty: string; readonly t: Translator; readonly onSelect: (item: ComposerPaletteItem) => void; readonly onClose: () => void; readonly embedded?: boolean; readonly pending?: boolean }): JSX.Element {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const listId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const visible = items.filter((item) => `${item.label} ${item.meta}`.toLowerCase().includes(query.toLowerCase())).slice(0, 20);
  const selectedIndex = visible.length > 0 ? Math.min(activeIndex, visible.length - 1) : 0;
  const activeOptionId = visible.length > 0 ? `${listId}-option-${selectedIndex}` : undefined;

  useEffect(() => {
    if (visible.length === 0) {
      if (activeIndex !== 0) setActiveIndex(0);
      return;
    }
    if (activeIndex >= visible.length) setActiveIndex(visible.length - 1);
  }, [activeIndex, visible.length]);

  useEffect(() => {
    if (activeOptionId === undefined) return;
    rootRef.current?.ownerDocument.getElementById(activeOptionId)?.scrollIntoView?.({ block: "nearest" });
  }, [activeOptionId]);

  return (
    <div ref={rootRef} className={cx("composer-palette", embedded && "composer-palette--embedded")} role={embedded ? "group" : "dialog"} aria-label={title}>
      {!embedded && <header><strong>{title}</strong><IconButton label={t("common.close")} onClick={onClose}><X aria-hidden="true" /></IconButton></header>}
      <input
        autoFocus
        type="search"
        role="combobox"
        aria-autocomplete="list"
        aria-controls={listId}
        aria-expanded="true"
        aria-activedescendant={activeOptionId}
        value={query}
        onChange={(event) => { setQuery(event.target.value); setActiveIndex(0); }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || (event.key === "Tab" && event.shiftKey)) return;
          const intent = resolveComposerPaletteKey(event.key, selectedIndex, visible.length);
          if (intent === null) return;
          event.preventDefault();
          if (intent.kind === "close") {
            onClose();
          } else if (intent.kind === "move") {
            setActiveIndex(intent.index);
          } else {
            const selected = visible[intent.index];
            if (selected !== undefined) onSelect(selected);
          }
        }}
        placeholder={t("common.filter")}
        aria-label={`${t("common.filter")} ${title}`}
      />
      <div id={listId} className="composer-palette__list" role="listbox" aria-busy={pending}>
        {visible.map((item, index) => <button id={`${listId}-option-${index}`} type="button" role="option" aria-selected={index === selectedIndex} disabled={pending && item.resourceCommand !== undefined} tabIndex={-1} key={item.id} onMouseMove={() => setActiveIndex(index)} onClick={() => onSelect(item)}><span>{item.label}</span><small>{item.meta}</small></button>)}
        {visible.length === 0 && <p>{empty}</p>}
      </div>
    </div>
  );
}

function deliveryModesFor(session: SessionView, advertised: readonly DeliveryMode[]): readonly DeliveryMode[] {
  if (session.state !== "running" && session.state !== "waiting" && session.state !== "retrying") {
    return advertised.includes("prompt") ? ["prompt"] : [];
  }
  return session.worktree?.checkoutPending ? [] : advertised.filter((mode) => mode !== "prompt");
}

function canSend(text: string, attachments: readonly AttachmentDraft[], mentions: readonly ComposerMentionDraft[], selectionQuotes: readonly ComposerSelectionQuoteDraft[], supportedModes: readonly DeliveryMode[], mode: DeliveryMode): boolean {
  return supportedModes.includes(mode) && (text.trim() !== "" || attachments.length > 0 || selectionQuotes.length > 0 || mentions.some((mention) => mention.kind === "message"));
}

function composerHistoryDraftSignature(document: JSONContent): string {
  return JSON.stringify(normalizeComposerDocument(document));
}

function attachmentsAllowed(attachments: readonly AttachmentDraft[], policy: { readonly images: boolean; readonly files: boolean; readonly maximumItems?: number; readonly maximumBytes?: number }): boolean {
  if (policy.maximumItems !== undefined && attachments.length > policy.maximumItems) return false;
  return attachments.every((attachment) => {
    if (policy.maximumBytes !== undefined && attachment.file.size > policy.maximumBytes) return false;
    return attachment.kind === "image" ? policy.images : policy.files;
  });
}

function queueDeliveryMode(turnRunning: boolean, supportedModes: readonly DeliveryMode[]): DeliveryMode | undefined {
  const mode: DeliveryMode = turnRunning ? "followUp" : "prompt";
  return supportedModes.includes(mode) ? mode : undefined;
}

function handleComposerKey(
  event: KeyboardEvent,
  preference: ComposerSendShortcutPreference,
  options: Parameters<typeof resolveComposerEnterIntent>[2],
  dispatch: (intent: "queue" | "steer") => void
): boolean {
  const intent = resolveComposerEnterIntent({
    key: event.key,
    shiftKey: event.shiftKey,
    altKey: event.altKey,
    metaKey: event.metaKey,
    ctrlKey: event.ctrlKey,
    repeat: event.repeat,
    isComposing: event.isComposing
  }, preference, options);
  if (intent === null || intent === "native") return false;
  event.preventDefault();
  if (intent !== "ignore") dispatch(intent);
  return true;
}

const pendingComposerDraftSaves = new Map<string, Promise<void>>();
const failedComposerDraftSaves = new Map<string, {
  readonly ownerKey: string;
  readonly ownerDocument: Document;
  readonly draft: ComposerDraft;
  readonly error: unknown;
}>();

function composerDraftSaveKey(serverId: string | undefined, profileId: string | undefined, sessionId: string): string {
  return JSON.stringify([serverId, profileId, sessionId]);
}

function rememberFailedComposerDraftSave(pending: PendingComposerDraftSave, error: unknown): void {
  failedComposerDraftSaves.set(composerDraftSaveKey(pending.serverId, pending.profileId, pending.sessionId), {
    ownerKey: pending.ownerKey, ownerDocument: pending.ownerDocument, draft: pending.draft, error
  });
}

function failedComposerDraftSave(serverId: string | undefined, profileId: string | undefined, sessionId: string, ownerKey: string, ownerDocument: Document) {
  const failed = failedComposerDraftSaves.get(composerDraftSaveKey(serverId, profileId, sessionId));
  return failed?.ownerKey === ownerKey && failed.ownerDocument === ownerDocument ? failed : undefined;
}

function pendingComposerDraftSave(serverId: string | undefined, profileId: string | undefined, sessionId: string): Promise<void> {
  return pendingComposerDraftSaves.get(composerDraftSaveKey(serverId, profileId, sessionId)) ?? Promise.resolve();
}

function enqueueDraftSave(
  chainRef: { current: Promise<void> },
  controllerRef: { current: AppController },
  sessionId: string,
  draft: ComposerDraft,
  onFailure?: (error: unknown) => void,
  beforeWrite?: Promise<unknown>,
  paired?: PendingComposerDraftSave["paired"]
): Promise<void> {
  const saveDraft = controllerRef.current.saveDraft;
  const serverId = controllerRef.current.state.activeProfile?.serverId;
  const profileId = controllerRef.current.state.activeProfile?.id;
  const key = composerDraftSaveKey(serverId, profileId, sessionId);
  const operation = Promise.all([chainRef.current, pendingComposerDraftSave(serverId, profileId, sessionId), beforeWrite])
    .then(() => paired ? saveDraft(sessionId, draft, paired) : saveDraft(sessionId, draft))
    .then(() => { failedComposerDraftSaves.delete(key); });
  const recorded = operation.catch((error: unknown) => {
    onFailure?.(error);
    throw error;
  });
  const settled = recorded.catch(() => undefined);
  chainRef.current = settled;
  pendingComposerDraftSaves.set(key, settled);
  void settled.then(() => {
    if (pendingComposerDraftSaves.get(key) === settled) pendingComposerDraftSaves.delete(key);
  });
  return recorded;
}

function preventDrag(event: DragEvent): void {
  event.preventDefault();
  event.stopPropagation();
}

function ownedEventElement(target: EventTarget | null, ownerDocument: Document): Element | null {
  if (target === null || typeof target !== "object") return null;
  const candidate = target as Partial<Element>;
  return candidate.ownerDocument === ownerDocument && typeof candidate.closest === "function"
    ? target as Element
    : null;
}

function revokeAttachments(attachments: readonly AttachmentDraft[]): void {
  for (const attachment of attachments) if (attachment.previewUrl !== undefined) URL.revokeObjectURL(attachment.previewUrl);
}

function withAttachmentPreview(attachment: AttachmentDraft): AttachmentDraft {
  return attachment.kind === "image" ? { ...attachment, previewUrl: URL.createObjectURL(attachment.file) } : attachment;
}

function withBrowserCommentPreview(item: BrowserCommentDraftItem): BrowserCommentDraftItem {
  return { ...item, screenshot: withAttachmentPreview(item.screenshot) };
}

function revokeBrowserCommentPreviews(items: readonly BrowserCommentDraftItem[]): void {
  revokeAttachments(items.map((item) => item.screenshot));
}

/** Compare the durable invocation that opened a cross-route Objective dialog.
 * Preview URLs are renderer-local, while File metadata and every authored
 * structured field remain part of the consumption fence. */
export function sameObjectiveInvocationDraft(left: ComposerDraft, right: ComposerDraft): boolean {
  const comparable = (draft: ComposerDraft) => {
    const document = normalizeComposerDocument(draft.editorDocument, draft.text);
    return {
      text: composerDocumentPlainText(document),
      voiceDictation: draft.voiceDictation === true,
      editorDocument: document,
      deliveryMode: draft.deliveryMode,
      mentions: draft.mentions,
      inlineMentionRanges: draft.inlineMentionRanges ?? [],
      extraDirectoryIds: draft.extraDirectoryIds ?? null,
      replyQuote: draft.replyQuote === undefined ? null : {
        generation: draft.replyQuote.generation.toString(),
        eventId: draft.replyQuote.eventId,
        messageId: draft.replyQuote.messageId,
        role: draft.replyQuote.role,
        excerpt: draft.replyQuote.excerpt
      },
      todoQuote: draft.todoQuote === undefined ? null : {
        partnerId: draft.todoQuote.partnerId,
        todoId: draft.todoQuote.todoId,
        revision: draft.todoQuote.revision.toString(),
        title: draft.todoQuote.title
      },
      attachments: draft.attachments.map(comparableAttachment),
      browserComments: (draft.browserComments ?? []).map(({ screenshot, ...comment }) => ({
        ...comment,
        screenshot: comparableAttachment(screenshot)
      }))
    };
  };
  return JSON.stringify(comparable(left)) === JSON.stringify(comparable(right));
}

function comparableAttachment(attachment: AttachmentDraft): object {
  return {
    id: attachment.id,
    kind: attachment.kind,
    annotationStrokes: attachment.annotationStrokes,
    file: {
      name: attachment.file.name,
      type: attachment.file.type,
      size: attachment.file.size,
      lastModified: attachment.file.lastModified
    }
  };
}

function browserCommentPageLabel(value: string): string {
  try {
    return new URL(value).host || value;
  } catch {
    return value;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : "Could not save the durable draft.";
}

function workspaceEntryPaths(entries: WorkspaceView["entries"]): readonly string[] {
  return entries.flatMap((entry) => [entry.path, ...workspaceEntryPaths(entry.children ?? [])]);
}
