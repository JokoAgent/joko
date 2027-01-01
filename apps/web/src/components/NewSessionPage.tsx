import type { JSONContent } from "@tiptap/core";
import { useSubscriptionQuotas } from "./use-subscription-quotas.js";
import { automaticTaskProviderGroupPrefix, checkPairedDraftRoundTrip, selectableTaskModelGroupConfig, type ListTaskModelGroupsResponse, type PreviewTaskModelGroupResponse } from "@joko/contracts";
import { draftLabels, inheritedCheckoutMode, followPairedDraft, prepareNewComposerClear, type DraftNotice } from "@joko/connection-transport";
import { decodeWebDraft, encodeNewComposerDraft } from "../paired-composer-draft.js";
import type { PairedNewDraftOrigin } from "../paired-draft-outbox.js";
import { extensionSettingsProfileKey } from "../extension-settings-operation.js";
import { resolveModelSpeed } from "../model-speed.js";
import { extraDirectoryAccessChoices } from "../extra-directory-access.js";
import type { WorktreeSparseProfileSelection } from "../model.js";
import { isScreenshotLanguage, resolveSparseProfile, screenshotLanguageLabel, sparseProfileUnavailable } from "@joko/contracts";
import { WorktreeDefaults } from "./WorktreeDefaults.js";
import { WorktreeProfileField } from "./WorktreeProfileField.js";
import { WorktreeBranchSync } from "./WorktreeBranchSync.js";
import {
  NewTaskWorktreeBar,
  checkDraftBranchBeforeStart,
  resolveNewTaskWorktreeMode,
  type NewTaskWorktreeMode
} from "./NewTaskWorktreeBar.js";
import {
  isWorktreeClutterSnoozed,
  worktreePreferenceKey,
  projectWorktreeOverride,
  type WorktreePreference
} from "../local-state.js";
import { ProvisionalDraftTask } from "../provisional-draft-task.js";
import { resolveTaskWorktreeName } from "../worktree-naming.js";
import { previewProvisionalTask } from "../provisional-draft-preview.js";
import { builtinSkillIntentForText } from "../builtin-skill-intent.js";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { DragEvent, JSX } from "react";
import {
  AlertTriangle,
  AtSign,
  FolderKanban,
  GitBranch,
  Image as ImageIcon,
  Menu,
  MessageSquarePlus,
  Paperclip,
  ScanLine,
  Send,
  Shield,
  Sparkles,
  Target as TargetIcon,
  X
} from "lucide-react";
import type { AppController } from "../controller.js";
import { authenticatedConnectionKey } from "../connection-owner.js";
import { ensureNewSessionModelProject } from "../new-session-model-project.js";
import { contactsDraftOwnerMatches, type ContactsDraftOwner } from "../contacts-draft.js";
import { resolveNewSessionModelRequest } from "../new-session-provider-model.js";
import {
  composerDirectoryReferencesAllowed,
  composerDocumentIsEmpty,
  composerDocumentPlainText,
  composerDocumentWithoutLostProjectReferences,
  emptyComposerDocument,
  normalizeComposerDocument,
  plainTextToComposerDocument
} from "../composer-quote-document.js";
import { defaultModelEffort, modelPreferenceOwnerId, preferredModelEffort, readModelPickerOwnerPreferences } from "../model-picker-preferences.js";
import { readAppDefaultModelPreference, setAppDefaultModelPreference, useAppDefaultModelPreference } from "../app-default-model-preferences.js";
import { isAppDefaultModelBridgeOwner, writeBackAppDefaultModel } from "../app-default-model-bridge.js";
import type { AppDefaultModelRouteValue } from "@joko/contracts";
import { remapComposerInlineMentionReplacement } from "../composer-mention-ranges.js";
import { composerMentionsAllowed, resolveComposerMentionPolicy } from "../composer-mention-policy.js";
import { browserCommentPreviewTag, removeBrowserCommentAndRepairChains } from "../browser-comment-draft.js";
import { applyPendingExtensionUse, resolvePendingExtensionUse } from "../extension-use-handoff.js";
import { extensionCommandInDraft, extensionSuggestionApplicable, extensionSuggestionPrompt, resolvePendingExtensionSuggestion, sameExtensionRecommendation, sameExtensionSuggestionOwner, serializeExtensionSuggestionOwner } from "../extension-suggestion-handoff.js";
import { newSessionSuggestionContext, pendingExtensionSuggestionContext } from "../new-session-suggestion-context.js";
import type { HomeTaskSuggestion } from "../extension-home-suggestions.js";
import type {
  AppSnapshot,
  AttachmentDraft,
  BrowserCommentDraftItem,
  ComposerDraft,
  ComposerInlineMentionRange,
  ComposerMentionDraft,
  NativeSessionCandidateView,
  NewSessionDraftSelection,
  NewSessionLocalDraft,
  ExtensionCatalogEntryView,
  NewSessionModelRequest,
  NewSessionDraft,
  ProvisionalTaskReceipt,
  PermissionMode,
  PendingExtensionSuggestionView,
  SessionView,
  LinkedWorktreeSummaryView,
  TargetWorktreeProbeView,
  TargetWorktreeWorkspaceSummaryView,
  WorktreeEligibilityView,
  WorktreeSourceView,
  WorkspaceEntryView
} from "../model.js";
import type { TargetDraft } from "../model.js";
import type { DelayedNewSessionDraft, FirstInputAcceptance, FirstInputDisposition, NewSessionSubmissionOwner, RegionCaptureTaskAttachment } from "../new-session-flow.js";
import { invalidTeam, teamLead, type NewTaskTeamDraft } from "../new-task-team.js";
import { NewTaskTeamEditor } from "./NewTaskTeamEditor.js";
import type { QueuedTaskCreationView } from "../offline-task-creation.js";
import { applyProjectConfiguration, inspectProjectConfiguration, localProjectConversion,
  type ProjectConversionCandidate, type ProjectConversionPlanner } from "../project-configuration-conversion.js";
import { ProjectConfigurationDialog, type ProjectConfigurationDecision } from "./ProjectConfigurationDialog.js";
import { randomUuid, sha256HexSync } from "../web-crypto.js";
import { resourceKindsForBackend } from "../resource-capabilities.js";
import { composerDocumentIsPlainTextInvocation } from "../skill-learning-command.js";
import { resolveRecentProject, retiredNewTaskProject, subscribeRecentProjectsChange, type RecentProject } from "../recent-projects.js";
import { homeSuggestionPromptKey, type HomeSuggestionId } from "../home-suggestions.js";
import { HomeEmptyImportCard } from "./HomeEmptyImportCard.js";
import {
  currentComposerPlatform,
  resolveComposerAttachmentPolicy,
  multilineComposerDocument, resolveComposerEnterIntent,
  resolveComposerPaletteKey,
  resolveTypedComposerPalette
} from "./composer-behavior.js";
import {
  composerBuiltInCommand,
  composerCommandItems,
  composerMentionItems,
  detectComposerCommandActivation,
  filterComposerPaletteItems,
  runtimeCommandOwnsApplicationCommand,
  type ComposerCommandActivation,
  type ComposerPaletteItem
} from "./composer-palette.js";
import { countComposerPasteLines } from "./composer-paste-pipeline.js";
import { insertNewSessionPaletteDocument, replaceNewSessionCommandDocument } from "./new-session-composer-document.js";
import {
  defaultNewSessionSelection,
  dialogueBackends,
  newSessionTargets,
  newSessionModelDefaults,
  newSessionSelectionValue,
  parseNewSessionSelection,
  resolveNewSessionExecutionOptions,
  unavailableRemoteDialogueBackend
} from "./new-session-options.js";
import { nativeSessionDiscoveryAvailability } from "./session-discovery.js";
import { ModelPicker, type ModelPickerSelection } from "./ModelPicker.js";
import { ProjectEditor, localProjectPickerOwner, sameProjectPickerOwner } from "./ProjectEditor.js";
import { RemoteProjectEditor, type RemoteProjectDraft } from "./RemoteProjectEditor.js";
import { NewTaskProjectPicker } from "./NewTaskProjectPicker.js";
import { ModelSourceNotice } from "./ModelSourceNotice.js";
import { modelSourceAccess, type ModelSourceSelection } from "../model-source-access.js";
import { PermissionSelector, permissionLabel } from "./PermissionSelector.js";
import { ComposerAddMenu } from "./ComposerAddMenu.js";
import { newCaptureAddress, useRegionCaptureComposer } from "../region-capture-composer.js";
import { ObjectiveDialog, objectiveLimitsFromDialog, type ObjectiveDialogLimits } from "./ObjectiveDialog.js";
import { PersonalDevelopmentSettings, rememberPersonalDevelopmentDoctor, type PersonalDevelopmentLaunch } from "./PersonalDevelopmentSettings.js";
import { ComposerAttachmentTray } from "./ComposerAttachmentTray.js";
import { editImageAttachment } from "../image-attachment.js";
import { ComposerInlineMentionPanel } from "./composer-inline-mention-panel.js";
import { HomeUsageDashboard } from "./HomeUsageDashboard.js";
import { HomeSuggestionList } from "./HomeSuggestionList.js";
import { ExtensionControlReview, needsExtensionControlReview } from "./ExtensionControlReview.js";
import { useNewSessionExtensionSuggestions } from "./use-new-session-extension-suggestions.js";
import { ComposerPastedTextDialog, type ComposerPastedTextDialogTarget } from "./ComposerPastedTextDialog.js";
import { ComposerRichTextEditor, type ComposerRichTextEditorHandle } from "./ComposerRichTextEditor.js";
import { VoiceInputOverlay } from "./VoiceInputOverlay.js";
import { useDraftVoiceInput } from "./use-draft-voice-input.js";
import { useGamepadVoiceInput } from "../gamepad-client.js";
import { useGamepadActions } from "../gamepad-actions.js";
import { ComposerAttachmentPicker, type ComposerAttachmentPickerRequirement } from "../composer-attachment-picker.js";
import { useHeldVoiceInput } from "./use-held-voice-input.js";
import { VoiceInputButton } from "./VoiceInputButton.js";
import { applyVoiceDraftResult, createVoiceDraftFence } from "./voice-draft-fence.js";
import { createVoiceInsertedEditTracker } from "./voice-inserted-edit.js";
import { useVoiceDictionaryLearning } from "./use-voice-dictionary-learning.js";
import {
  composerCaretTextOffset,
  composerDirectoryQueryToken,
  composerMentionCatalog,
  composerMentionNeedsTrailingSeparator,
  composerMentionsFromRanges,
  composerSelectionTextRange,
  detectComposerInlineMention,
  firstEnabledComposerMentionIndex,
  replaceComposerDocumentTextRange,
  resolveComposerInlineMentionKey,
  resolveComposerMentionResults,
  restoreComposerInlineMentionRanges,
  setComposerCaretTextOffset,
  type ComposerInlineMentionActivation,
  type ComposerMentionCatalogItem,
  type ComposerMentionProviderState
} from "./composer-inline-mention.js";
import { workspacePathStyleForRoot } from "./workspace-tree-state.js";
import { isComposerBlankPointerTarget } from "./composer-blank-focus.js";
import { resolveComposerRouteReferenceFromRuntime } from "./composer-route-reference-runtime.js";
import { classifyComposerInternalDrop } from "./composer-internal-drop.js";
import type { Translator } from "./types.js";
import { Button, IconButton, Modal, Pill, cx, formatBytes, formatRelativeTime, CheckboxControl, RadioControl, SelectControl } from "./ui.js";

interface NewSessionPageProps {
  readonly controller: AppController;
  readonly snapshot: AppSnapshot;
  readonly initialTargetId?: string;
  readonly initialDialogueBackendId?: string;
  readonly recommendationNonce?: string;
  readonly initialModel?: NewSessionModelRequest;
  readonly contactsDraft?: ContactsDraftOwner;
  readonly projectPickerRequest?: NewSessionProjectPickerRequest;
  readonly onProjectPickerRequestConsumed?: (requestId: number) => void;
  readonly regionCaptureAttachment?: RegionCaptureTaskAttachment;
  readonly onRegionCaptureConsumed?: (id: string) => void;
  readonly navigationOpen: boolean;
  readonly t: Translator;
  readonly onOpenNavigation: () => void;
  readonly onClose: () => void;
  readonly onSubmit: (session: DelayedNewSessionDraft, input: ComposerDraft, owner: NewSessionSubmissionOwner) => Promise<void>;
}

export interface NewSessionProjectPickerRequest {
  readonly requestId: number;
  readonly ownerDocument: Document;
  readonly profileId: string;
  readonly serverId: string;
  readonly connectionGeneration: bigint;
  readonly sourceNavigationRevision: number;
}

interface NewTaskWorkspaceMentionIndex {
  readonly workspaceId: string;
  readonly status: "loading" | "ready" | "error";
  readonly paths: readonly string[];
  readonly truncated: boolean;
  readonly error?: string;
}

interface FullAccessConfirmation {
  readonly scope: object;
  readonly ownerDocument: Document;
}

interface NewTaskSubmitOptions {
  readonly importHistoryOnly?: true;
  readonly firstInputDisposition?: FirstInputDisposition;
  readonly allowEmpty?: boolean;
  readonly propagateError?: boolean;
  readonly clearDraftOnAccepted?: boolean;
  readonly captureAttachment?: AttachmentDraft;
}

interface NewTaskInlineMentionActivation extends ComposerInlineMentionActivation {
  readonly source: "typed" | "button";
}

/** Delayed-create route rendered within Joko's visual language. */
export function NewSessionPage({ controller, snapshot, initialTargetId, initialDialogueBackendId, recommendationNonce, initialModel, contactsDraft, projectPickerRequest, onProjectPickerRequestConsumed, regionCaptureAttachment, onRegionCaptureConsumed, navigationOpen, t, onOpenNavigation, onClose, onSubmit }: NewSessionPageProps): JSX.Element {
  const contactsOwnerCurrent = contactsDraft === undefined || contactsDraftOwnerMatches(contactsDraft, controller.state.activeProfile);
  const externalImportProfile = controller.state.activeProfile;
  const externalImportConnection = controller.state.sessionAccess || controller.state.taskSource?.kind === "joined"
    ? undefined : authenticatedConnectionKey(controller.state);
  const externalImportOwner = externalImportProfile && JSON.stringify([externalImportProfile.serverId, externalImportProfile.deviceId]);
  const projectTargets = contactsDraft === undefined ? snapshot.targets.filter((target) => !target.archived) : [];
  const activeTargets = newSessionTargets(projectTargets, snapshot.settings.backendSettings).filter((target) => {
    const candidate = snapshot.backends.find((backend) => backend.id === target.backendId);
    return candidate !== undefined
      && candidate.health !== "unavailable"
      && candidate.capabilities.get("input.text")?.supported === true;
  });
  const eligibleDialogueBackends = dialogueBackends(snapshot.backends, snapshot.settings.backendSettings);
  const pickerOwnerId = modelPreferenceOwnerId(controller.state.activeProfile?.serverId);
  const suggestions = useMemo(() => newSessionModelDefaults(snapshot, readModelPickerOwnerPreferences(pickerOwnerId)),
    [pickerOwnerId, snapshot.backends, snapshot.providers, snapshot.models, snapshot.settings.backendSettings]);
  // A suggested subscription must not move an existing project or override a configured Backend default.
  const suggestedDialogue = activeTargets.length === 0 && !snapshot.settings.backendSettings.some(setting =>
    setting.model && setting.backendId === eligibleDialogueBackends[0]?.id) ? suggestions.preferredBackendId : undefined;
  const requestedTargetSelection: NewSessionDraftSelection | undefined = initialTargetId === undefined
    ? undefined
    : { kind: "target", targetId: initialTargetId };
  const requestedSelection: NewSessionDraftSelection | undefined = requestedTargetSelection ?? (initialDialogueBackendId !== undefined
    && eligibleDialogueBackends.some((backend) => backend.id === initialDialogueBackendId)
    ? { kind: "dialogue", backendId: initialDialogueBackendId }
    : undefined);
  const [selection, setSelection] = useState<NewSessionDraftSelection | undefined>(() => requestedSelection ?? defaultNewSessionSelection(activeTargets, eligibleDialogueBackends,
    readAppDefaultModelPreference(controller.state.activeProfile?.serverId).current?.backendId ?? suggestedDialogue));
  const [projectEditorOpen, setProjectEditorOpen] = useState(false);
  const [projectEditorInitialDirectory, setProjectEditorInitialDirectory] = useState<string>();
  const [projectCreatePending, setProjectCreatePending] = useState(false);
  const [projectCreateError, setProjectCreateError] = useState<string>();
  const [remoteProjectEditorOpen, setRemoteProjectEditorOpen] = useState(false);
  const [remoteProjectCreatePending, setRemoteProjectCreatePending] = useState(false);
  const [remoteProjectCreateError, setRemoteProjectCreateError] = useState<string>();
  const [projectBrowsePending, setProjectBrowsePending] = useState(false);
  const [projectBrowseError, setProjectBrowseError] = useState<string>();
  const [openPickerRequestId, setOpenPickerRequestId] = useState<number>();
  const pickerOpenSequenceRef = useRef(0);
  const [recentProjects, setRecentProjects] = useState<{ readonly owner: string; readonly entries: readonly RecentProject[] }>();
  const [recentProjectsError, setRecentProjectsError] = useState<string>();
  const recentProjectsEpochRef = useRef(0);
  const pageRef = useRef<HTMLElement>(null);
  const consumedPickerRequestIdRef = useRef<number | undefined>(undefined);
  const projectCreateEpochRef = useRef(0);
  const remoteProjectCreateEpochRef = useRef(0);
  const remoteProjectConnectionEpochRef = useRef(0);
  const projectBrowseEpochRef = useRef(0);
  const [startKind, setStartKind] = useState<"fresh" | "attach">("fresh");
  const [team, setTeam] = useState<NewTaskTeamDraft>();
  const [nativeSessions, setNativeSessions] = useState<readonly NativeSessionCandidateView[]>([]);
  const [nativeReference, setNativeReference] = useState("");
  const [nativeLoading, setNativeLoading] = useState(false);
  const [nativeError, setNativeError] = useState<string>();
  const [nativeDiscoveryState, setNativeDiscoveryState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [nativeDiscoveryOwnerScope, setNativeDiscoveryOwnerScope] = useState<object>();
  const [nativeDiscoveryRevision, setNativeDiscoveryRevision] = useState(0);
  const [nativeSelectionWarning, setNativeSelectionWarning] = useState<string>();
  const [modelKey, setModelKey] = useState("");
  const [taskModelGroupId, setTaskModelGroupId] = useState<string>();
  const [taskModelGroupList, setTaskModelGroupList] = useState<{ readonly scope: string; readonly value: ListTaskModelGroupsResponse }>();
  const [taskModelGroupPreview, setTaskModelGroupPreview] = useState<{ readonly key: string; readonly value: PreviewTaskModelGroupResponse }>();
  const [effort, setEffort] = useState("");
  const [fastMode, setFastMode] = useState<boolean | "ultrafast">(false);
  const [permissionMode, setPermissionMode] = useState<PermissionMode>("ask");
  const [fullAccessConfirmation, setFullAccessConfirmation] = useState<FullAccessConfirmation>();
  const [contactsTrust, setContactsTrust] = useState<{ readonly connectionGeneration: number; readonly backendId: string }>();
  const [planMode, setPlanMode] = useState(false);
  const [pendingIsolation, setPendingIsolation] = useState<{ readonly owner: string; readonly enabled: boolean }>();
  const [heldCheckout, setHeldCheckout] = useState<{ readonly owner: string; readonly mode: WorktreePreference }>();
  const [worktreeAuthority, setWorktreeAuthority] = useState<string>();
  const [worktreeChoice, setWorktreeChoice] = useState<{
    readonly owner: string; readonly project: string; readonly sourceRef: string | undefined; readonly refreshRemote: boolean;
    readonly sparseProfile?: WorktreeSparseProfileSelection | null;
  }>();
  const [worktreeProbe, setWorktreeProbe] = useState<TargetWorktreeProbeView>();
  const [worktreeSources, setWorktreeSources] = useState<readonly WorktreeSourceView[]>([]);
  const [worktreeLoading, setWorktreeLoading] = useState(false);
  const [worktreeError, setWorktreeError] = useState<string>();
  const [worktreeProbeRevision, setWorktreeProbeRevision] = useState(0);
  const [worktreePreferenceSaving, setWorktreePreferenceSaving] = useState(false);
  const [worktreeSummary, setWorktreeSummary] = useState<TargetWorktreeWorkspaceSummaryView>();
  const [storedExistingWorktree, setWtExistingWorktree] = useState<LinkedWorktreeSummaryView>();
  const [storedOneOff, setWtOneOff] = useState(false);
  const [storedUseMainOnce, setWtUseMainOnce] = useState(false);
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
  const [editorDocument, setEditorDocument] = useState<JSONContent>(emptyComposerDocument);
  const [mentions, setMentions] = useState<readonly ComposerMentionDraft[]>([]);
  const [inlineMentionRanges, setInlineMentionRanges] = useState<readonly ComposerInlineMentionRange[]>([]);
  const [attachments, setAttachments] = useState<readonly AttachmentDraft[]>([]);
  const [browserComments, setBrowserComments] = useState<readonly BrowserCommentDraftItem[]>([]);
  const [extraDirectoryIds, setExtraDirectoryIds] = useState<readonly string[]>([]);
  const builtinSkillIntentRef = useRef<NewSessionLocalDraft["builtinSkillIntent"]>(undefined);
  const extensionCommandRef = useRef<NewSessionLocalDraft["extensionCommand"]>(undefined);
  const [attachmentError, setAttachmentError] = useState<string>();
  const [draftError, setDraftError] = useState<string>();
  const [preparation, setPreparation] = useState<ProvisionalTaskReceipt>();
  const [prewarmInputIntent, setPrewarmInputIntent] = useState(false);
  const preparationRef = useRef<ProvisionalTaskReceipt | undefined>(undefined);
  const [dragging, setDragging] = useState(false);
  const [submittingTask, setSubmitting] = useState(false);
  const [restoringQueuedDraft, setRestoringQueuedDraft] = useState(false);
  const queuedRestoreRef = useRef<symbol | undefined>(undefined);
  const submitting = submittingTask || restoringQueuedDraft;
  const [personalDevelopmentLaunch, setPersonalDevelopmentLaunch] = useState<PersonalDevelopmentLaunch>();
  const [objectiveDialog, setObjectiveDialog] = useState<{
    readonly initialText: string;
    readonly ownerDocument: Document;
    readonly submissionScope: object;
    readonly submissionEpoch: object;
  }>();
  const [palette, setPalette] = useState<"add" | "mention" | "commands">();
  const [inlineMentionActivation, setInlineMentionActivation] = useState<NewTaskInlineMentionActivation>();
  const [inlineMentionActiveIndex, setInlineMentionActiveIndex] = useState(0);
  const [commandActivation, setCommandActivation] = useState<ComposerCommandActivation>();
  const [commandActiveIndex, setCommandActiveIndex] = useState(0);
  const [workspaceMentionIndex, setWorkspaceMentionIndex] = useState<NewTaskWorkspaceMentionIndex>();
  const [workspaceMentionReload, setWorkspaceMentionReload] = useState(0);
  const [pastedTextTarget, setPastedTextTarget] = useState<ComposerPastedTextDialogTarget>();
  const [hydrated, setHydrated] = useState(false);
  const [hydratedProfileScope, setHydratedProfileScope] = useState<string>();
  const [pairedHydration, setPairedHydration] = useState<string>();
  const [hydrationRevision, setHydrationRevision] = useState(0);
  const [restoredQueueRevision, setRestoredQueueRevision] = useState(0);
  const [queuedCreations, setQueuedCreations] = useState<readonly QueuedTaskCreationView[]>([]);
  const [recommendationReturn, setRecommendationReturn] = useState<{ pending: PendingExtensionSuggestionView; document: JSONContent }>();
  const [recommendationBusy, setRecommendationBusy] = useState(false);
  const [suggestionPreview, setSuggestionPreview] = useState<string>();
  const [recommendationRetry, setRecommendationRetry] = useState(false);
  const [recommendationRetryRevision, setRecommendationRetryRevision] = useState(0);
  const [recommendationHydrationRetryRevision, setRecommendationHydrationRetryRevision] = useState(0);
  const [recommendationRestored, setRecommendationRestored] = useState(false);
  const recommendationFlightRef = useRef<object | undefined>(undefined);
  const [workspacePreparationOwnerScope, setWorkspacePreparationOwnerScope] = useState<object>();
  const [workspacePreparationState, setWorkspacePreparationState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [workspacePreparationError, setWorkspacePreparationError] = useState<string>();
  const [workspacePreparationRevision, setWorkspacePreparationRevision] = useState(0);
  const richEditorRef = useRef<ComposerRichTextEditorHandle>(null);
  const composerRootRef = useRef<HTMLDivElement>(null);
  const [voiceRoot, setVoiceRoot] = useState<HTMLDivElement>();
  const bindComposer = useCallback((node: HTMLDivElement | null) => { composerRootRef.current = node; setVoiceRoot(node ?? undefined); }, []);
  const [voiceSendTarget, setVoiceSendTarget] = useState<HTMLButtonElement>();
  const bindVoiceSend = useCallback((node: HTMLButtonElement | null) => setVoiceSendTarget(node ?? undefined), []);
  const voiceCaretRef = useRef<number | undefined>(undefined);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const attachmentPicker = useMemo(() => new ComposerAttachmentPicker(), []);
  const editorDocumentRef = useRef(editorDocument);
  const textRef = useRef(text);
  const mentionsRef = useRef(mentions);
  const inlineMentionRangesRef = useRef(inlineMentionRanges);
  const attachmentsRef = useRef(attachments);
  const browserCommentsRef = useRef(browserComments);
  const submissionRef = useRef<object | undefined>(undefined);
  const submittingRef = useRef(submitting);
  const submissionAbortRef = useRef<AbortController | undefined>(undefined);
  const submissionOriginRef = useRef<NewSessionSubmissionOwner | undefined>(undefined);
  const [conversionDialog, setConversionDialog] = useState<{
    readonly candidates: readonly ProjectConversionCandidate[];
    readonly ownerDocument: Document;
    readonly decide: (decision: ProjectConfigurationDecision) => void;
  }>();
  const prewarmConversion = useRef<{ readonly scope: string; readonly available: boolean } | undefined>(undefined);
  const fullAccessConfirmationRef = useRef<FullAccessConfirmation | undefined>(undefined);
  const mountedRef = useRef(true);
  const controllerRef = useRef(controller);
  const translatorRef = useRef(t);
  const draftSaveChainRef = useRef<Promise<void>>(Promise.resolve());
  const latestDraftRef = useRef<{ readonly controller: AppController; readonly draft: NewSessionLocalDraft;
    readonly paired?: PairedNewDraftOrigin } | undefined>(undefined);
  const lastSavedDraftRef = useRef<NewSessionLocalDraft | undefined>(undefined);
  const queuedEmptyDocumentRef = useRef<JSONContent | undefined>(undefined);
  const [retainedLinkedCheckout, setRetainedLinkedCheckout] = useState<{
    readonly owner: string; readonly worktreeKey: string; readonly branch: string;
  }>();
  const contactsDialogueRef = useRef<NewSessionLocalDraft["contactsDialogue"]>(undefined);
  const restoredExecutionRef = useRef<NewSessionLocalDraft | undefined>(undefined);
  const consumedModelRequestRef = useRef<string | undefined>(undefined);
  const typedPaletteTriggerRef = useRef<"/" | "@" | undefined>(undefined);
  const inlineMentionActivationRef = useRef<NewTaskInlineMentionActivation | undefined>(undefined);
  const suppressedInlineMentionFromRef = useRef<number | undefined>(undefined);
  const commandActivationRef = useRef<ComposerCommandActivation | undefined>(undefined);
  const commandComposingRef = useRef(false);
  const suppressedCommandFromRef = useRef<number | undefined>(undefined);
  const worktreeProbeSequenceRef = useRef(0);
  const worktreePreferenceSavingRef = useRef(false);
  const sourceWrite = useRef<AbortController | undefined>(undefined);
  const defaultWrite = useRef<AbortController | undefined>(undefined);
  controllerRef.current = controller;
  translatorRef.current = t;
  editorDocumentRef.current = editorDocument;
  textRef.current = text;
  mentionsRef.current = mentions;
  inlineMentionRangesRef.current = inlineMentionRanges;
  attachmentsRef.current = attachments;
  browserCommentsRef.current = browserComments;
  submittingRef.current = submitting;
  commandActivationRef.current = commandActivation;

  const replaceInlineMentionActivation = (next: NewTaskInlineMentionActivation | undefined): void => {
    inlineMentionActivationRef.current = next;
    setInlineMentionActivation(next);
  };

  const replaceMentions = (nextMentions: readonly ComposerMentionDraft[], nextRanges: readonly ComposerInlineMentionRange[]): void => {
    mentionsRef.current = nextMentions;
    inlineMentionRangesRef.current = nextRanges;
    setMentions(nextMentions);
    setInlineMentionRanges(nextRanges);
  };

  const replaceBrowserComments = (next: readonly BrowserCommentDraftItem[]): void => {
    browserCommentsRef.current = next;
    setBrowserComments(next);
  };

  const replaceCommandActivation = (next: ComposerCommandActivation | undefined): void => {
    commandActivationRef.current = next;
    setCommandActivation(next);
  };

  const selectionKey = selection === undefined ? "" : newSessionSelectionValue(selection);
  const profileScope = `${controller.state.activeProfile?.serverId ?? ""}\u0000${controller.state.activeProfile?.id ?? ""}`;
  const pairedPin = controller.state.activeProfile && extensionSettingsProfileKey(controller.state.activeProfile);
  const preparationOwner = useMemo(() => ({}), [profileScope, controller.state.connectionGeneration]);
  const preparationOwnerRef = useRef(preparationOwner); preparationOwnerRef.current = preparationOwner;
  const taskQueue = controller.queuedTaskCreations;
  // Restoring an existing local form belongs to this editor and pairing.
  // A late checkout probe can retire a submission without retiring this read.
  useLayoutEffect(() => {
    const ownerWindow = pageRef.current?.ownerDocument.defaultView;
    const retire = () => {
      if (!queuedRestoreRef.current) return;
      queuedRestoreRef.current = undefined;
      setRestoringQueuedDraft(false);
    };
    const hide = () => {
      if (!queuedRestoreRef.current) return;
      retire();
      setHydrated(false);
      setRestoredQueueRevision(value => value + 1);
    };
    ownerWindow?.addEventListener("pagehide", hide);
    return () => { ownerWindow?.removeEventListener("pagehide", hide); retire(); };
  }, [profileScope, pairedPin, initialTargetId, initialDialogueBackendId, contactsDraft, recommendationNonce]);
  useEffect(() => {
    setQueuedCreations([]);
    if (!taskQueue || contactsDraft || recommendationNonce) return;
    let active = true;
    let revision = 0;
    const refresh = () => {
      const request = ++revision;
      void taskQueue.list().then(rows => { if (active && request === revision) setQueuedCreations(rows); }).catch(() => undefined);
    };
    const unsubscribe = taskQueue.subscribe(refresh);
    refresh();
    return () => { active = false; unsubscribe(); };
  }, [taskQueue, contactsDraft, recommendationNonce]);
  const provisionalTask = useMemo(() => new ProvisionalDraftTask({
    api: controller,
    read: () => preparationRef.current,
    isCurrent: () => preparationOwnerRef.current === preparationOwner && controllerRef.current.state.connectionState === "connected",
    save: async receipt => {
      if (preparationOwnerRef.current !== preparationOwner) throw new Error("The new task draft owner changed.");
      const current = latestDraftRef.current;
      if (!current) throw new Error("The new task draft has not been saved yet.");
      preparationRef.current = receipt;
      setPreparation(receipt);
      const draft = { ...current.draft, preparation: receipt };
      latestDraftRef.current = { ...current, draft };
      await enqueueNewSessionDraftSave(draftSaveChainRef, { current: current.controller }, draft, current.paired);
      if (preparationOwnerRef.current !== preparationOwner) throw new Error("The new task draft owner changed.");
      lastSavedDraftRef.current = draft;
    }
  }), [preparationOwner]);
  const modelSelectionScope = useMemo(() => ({}), [selection, profileScope, controller.state.connectionGeneration]);
  const modelSelectionScopeRef = useRef(modelSelectionScope);
  modelSelectionScopeRef.current = modelSelectionScope;
  useLayoutEffect(() => { builtinSkillIntentRef.current = undefined; extensionCommandRef.current = undefined; }, [profileScope]);
  useLayoutEffect(() => {
    remoteProjectConnectionEpochRef.current += 1;
    remoteProjectCreateEpochRef.current += 1;
    setRemoteProjectCreatePending(false);
    setRemoteProjectCreateError(undefined);
  }, [controller.state.connectionState]);
  useLayoutEffect(() => {
    const request = projectPickerRequest;
    if (!hydrated || hydratedProfileScope !== profileScope || request === undefined
      || consumedPickerRequestIdRef.current === request.requestId) return;
    consumedPickerRequestIdRef.current = request.requestId;
    onProjectPickerRequestConsumed?.(request.requestId);
    const page = pageRef.current;
    const ownerDocument = request.ownerDocument;
    const ownerWindow = ownerDocument.defaultView;
    const profile = controller.state.activeProfile;
    const navigationRevision = controller.state.navigationRevision ?? 0;
    if (page === null || !page.isConnected || page.ownerDocument !== ownerDocument
      || ownerWindow === null || ownerWindow.closed || ownerDocument.visibilityState !== "visible" || !ownerDocument.hasFocus()
      || ownerDocument.body.classList.contains("modal-open") || ownerDocument.body.dataset.appShortcutRecording === "1"
      || ownerDocument.querySelector("[role='listbox'], [data-new-task-project-picker][data-state='open']") !== null
      || ownerDocument.querySelector("[data-gamepad-preview]") !== null
      || controller.state.route.kind !== "newSession" || controller.state.connectionState !== "connected"
      || profile?.id !== request.profileId || profile.serverId !== request.serverId
      || snapshot.generation !== request.connectionGeneration || controller.state.snapshot.generation !== request.connectionGeneration
      || navigationRevision < request.sourceNavigationRevision || navigationRevision > request.sourceNavigationRevision + 1) return;
    setOpenPickerRequestId(++pickerOpenSequenceRef.current);
  }, [controller, hydrated, hydratedProfileScope, onProjectPickerRequestConsumed, profileScope, projectPickerRequest, snapshot.generation]);
  useEffect(() => {
    projectCreateEpochRef.current += 1;
    remoteProjectCreateEpochRef.current += 1;
    projectBrowseEpochRef.current += 1;
    setProjectEditorOpen(false);
    setProjectEditorInitialDirectory(undefined);
    setProjectCreatePending(false);
    setProjectCreateError(undefined);
    setRemoteProjectEditorOpen(false);
    setRemoteProjectCreatePending(false);
    setRemoteProjectCreateError(undefined);
    setProjectBrowsePending(false);
    setProjectBrowseError(undefined);
  }, [profileScope, snapshot.generation]);
  useEffect(() => {
    recentProjectsEpochRef.current += 1;
    setRecentProjects(undefined);
    setRecentProjectsError(undefined);
  }, [profileScope, snapshot.generation]);
  const loadRecentProjects = (): void => {
    const current = controllerRef.current;
    if (current.state.connectionState !== "connected" || current.state.activeProfile === undefined
      || current.state.route.kind !== "newSession"
      || `${current.state.activeProfile.serverId}\u0000${current.state.activeProfile.id}` !== profileScope) return;
    const owner = profileScope;
    const generation = current.state.snapshot.generation;
    const epoch = ++recentProjectsEpochRef.current;
    const read = current.readRecentProjects?.() ?? Promise.resolve([]);
    void read.then((entries) => {
      const state = controllerRef.current.state;
      if (recentProjectsEpochRef.current !== epoch || state.connectionState !== "connected"
        || state.activeProfile === undefined || `${state.activeProfile.serverId}\u0000${state.activeProfile.id}` !== owner
        || state.snapshot.generation !== generation) return;
      setRecentProjects({ owner, entries });
      setRecentProjectsError(undefined);
    }).catch((cause: unknown) => {
      const state = controllerRef.current.state;
      if (recentProjectsEpochRef.current !== epoch || state.connectionState !== "connected"
        || state.activeProfile === undefined || `${state.activeProfile.serverId}\u0000${state.activeProfile.id}` !== owner
        || state.snapshot.generation !== generation) return;
      setRecentProjects({ owner, entries: [] });
      setRecentProjectsError(cause instanceof Error ? cause.message : t("error.unexpected"));
    });
  };
  const loadRecentProjectsRef = useRef(loadRecentProjects);
  loadRecentProjectsRef.current = loadRecentProjects;
  useEffect(() => subscribeRecentProjectsChange(profileScope, () => loadRecentProjectsRef.current()), [profileScope]);
  useEffect(() => {
    if (recentProjects?.owner === profileScope && recentProjects.entries.some(entry => retiredNewTaskProject(snapshot, entry.targetId))) {
      loadRecentProjectsRef.current();
    }
  }, [profileScope, controller.state.connectionState, snapshot.targets]);
  const removeRecentProject = (entry: RecentProject): void => {
    const current = controllerRef.current;
    if (current.state.connectionState !== "connected" || current.state.route.kind !== "newSession"
      || current.state.activeProfile === undefined
      || `${current.state.activeProfile.serverId}\u0000${current.state.activeProfile.id}` !== profileScope) return;
    const epoch = ++recentProjectsEpochRef.current;
    const generation = current.state.snapshot.generation;
    void current.removeRecentProject(entry).then((entries) => {
      const state = controllerRef.current.state;
      if (recentProjectsEpochRef.current !== epoch || state.connectionState !== "connected"
        || state.activeProfile === undefined || `${state.activeProfile.serverId}\u0000${state.activeProfile.id}` !== profileScope
        || state.snapshot.generation !== generation) return;
      setRecentProjects({ owner: profileScope, entries });
      setRecentProjectsError(undefined);
    }).catch((cause: unknown) => {
      const state = controllerRef.current.state;
      if (recentProjectsEpochRef.current !== epoch || state.connectionState !== "connected"
        || state.activeProfile === undefined || `${state.activeProfile.serverId}\u0000${state.activeProfile.id}` !== profileScope
        || state.snapshot.generation !== generation) return;
      setRecentProjectsError(cause instanceof Error ? cause.message : t("error.unexpected"));
    });
  };
  const browseProjectDirectory = (): void => {
    const picker = window.jokoDesktop?.projects?.pickDirectory;
    const owner = localProjectPickerOwner(controller);
    const ownerDocument = pageRef.current?.ownerDocument;
    if (picker === undefined || owner === undefined || ownerDocument === undefined || projectBrowsePending
      || controller.state.route.kind !== "newSession") return;
    const epoch = ++projectBrowseEpochRef.current;
    const generation = controller.state.snapshot.generation;
    const navigationRevision = controller.state.navigationRevision ?? 0;
    const ownsResult = (): boolean => {
      const current = controllerRef.current;
      const state = current.state;
      return mountedRef.current && projectBrowseEpochRef.current === epoch
        && pageRef.current?.isConnected === true && pageRef.current.ownerDocument === ownerDocument
        && ownerDocument.defaultView !== null && !ownerDocument.defaultView.closed
        && ownerDocument.visibilityState === "visible" && ownerDocument.hasFocus()
        && !ownerDocument.body.classList.contains("modal-open")
        && state.route.kind === "newSession" && state.snapshot.generation === generation
        && (state.navigationRevision ?? 0) === navigationRevision
        && sameProjectPickerOwner(localProjectPickerOwner(current), owner);
    };
    setProjectBrowsePending(true);
    setProjectBrowseError(undefined);
    void picker(owner).then((result) => {
      if (!ownsResult()) return;
      if (result.cancelled) {
        setOpenPickerRequestId(++pickerOpenSequenceRef.current);
      } else {
        setProjectEditorInitialDirectory(result.path);
        setProjectCreateError(undefined);
        setProjectEditorOpen(true);
      }
    }).catch((cause: unknown) => {
      if (!ownsResult()) return;
      setProjectBrowseError(cause instanceof Error ? cause.message : t("error.unexpected"));
      setOpenPickerRequestId(++pickerOpenSequenceRef.current);
    }).finally(() => {
      if (ownsResult()) setProjectBrowsePending(false);
    });
  };
  const createProject = (draft: TargetDraft): void => {
    if (projectCreatePending || controller.state.connectionState !== "connected"
      || controller.state.activeProfile === undefined || controller.state.route.kind !== "newSession") return;
    const epoch = ++projectCreateEpochRef.current;
    const owner = {
      profileId: controller.state.activeProfile?.id,
      serverId: controller.state.activeProfile?.serverId,
      generation: controller.state.snapshot.generation,
      navigationRevision: controller.state.navigationRevision ?? 0
    };
    const ownsResult = (): boolean => {
      const current = controllerRef.current.state;
      return mountedRef.current && projectCreateEpochRef.current === epoch && current.connectionState === "connected"
        && current.activeProfile?.id === owner.profileId && current.activeProfile?.serverId === owner.serverId
        && current.snapshot.generation === owner.generation && current.route.kind === "newSession"
        && (current.navigationRevision ?? 0) === owner.navigationRevision;
    };
    setProjectCreatePending(true);
    setProjectCreateError(undefined);
    void controller.createTarget(draft).then((targetId) => {
      if (!ownsResult()) return;
      setSelection({ kind: "target", targetId });
      setStartKind("fresh");
      setNativeReference("");
      setNativeSelectionWarning(undefined);
      setProjectEditorOpen(false);
    }).catch((cause: unknown) => {
      if (ownsResult()) setProjectCreateError(cause instanceof Error ? cause.message : t("error.unexpected"));
    }).finally(() => {
      if (ownsResult()) setProjectCreatePending(false);
    });
  };
  const createRemoteProject = (draft: RemoteProjectDraft): void => {
    if (remoteProjectCreatePending || controller.state.connectionState !== "connected"
      || controller.state.activeProfile === undefined || controller.state.route.kind !== "newSession") return;
    const epoch = ++remoteProjectCreateEpochRef.current;
    const owner = {
      connectionEpoch: remoteProjectConnectionEpochRef.current,
      profileId: controller.state.activeProfile.id,
      serverId: controller.state.activeProfile.serverId,
      deviceId: controller.state.activeProfile.deviceId,
      origin: controller.state.activeProfile.origin,
      generation: controller.state.snapshot.generation,
      navigationRevision: controller.state.navigationRevision ?? 0
    };
    const ownsResult = (): boolean => {
      const current = controllerRef.current.state;
      return mountedRef.current && remoteProjectCreateEpochRef.current === epoch
        && remoteProjectConnectionEpochRef.current === owner.connectionEpoch
        && current.connectionState === "connected" && current.activeProfile?.id === owner.profileId
        && current.activeProfile.serverId === owner.serverId && current.activeProfile.deviceId === owner.deviceId
        && current.activeProfile.origin === owner.origin && current.snapshot.generation === owner.generation
        && current.route.kind === "newSession" && (current.navigationRevision ?? 0) === owner.navigationRevision;
    };
    setRemoteProjectCreatePending(true);
    setRemoteProjectCreateError(undefined);
    const creation = "peer" in draft
      ? controller.createDevicePeerTarget(draft)
      : controller.createRemoteTarget(draft);
    void creation.then((targetId) => {
      if (!ownsResult()) return;
      setSelection({ kind: "target", targetId });
      setStartKind("fresh");
      setNativeReference("");
      setNativeSelectionWarning(undefined);
      setRemoteProjectEditorOpen(false);
    }).catch((cause: unknown) => {
      if (ownsResult()) setRemoteProjectCreateError(cause instanceof Error ? cause.message : t("error.unexpected"));
    }).finally(() => {
      if (ownsResult()) setRemoteProjectCreatePending(false);
    });
  };
  const selected = selection?.kind === "target" ? snapshot.targets.find((target) => target.id === selection.targetId) : undefined;
  // A deletion drops the Target from the snapshot before the dialogue fallback runs.
  const selectedProjectBackend = useRef<{ owner: string; targetId: string; backendId: string } | undefined>(undefined);
  useLayoutEffect(() => {
    const owner = pairedPin ?? profileScope;
    const previous = selectedProjectBackend.current;
    if (selected) selectedProjectBackend.current = { owner, targetId: selected.id, backendId: selected.backendId };
    else if (selection?.kind !== "target" || previous?.owner !== owner || previous.targetId !== selection.targetId) {
      selectedProjectBackend.current = undefined;
    }
  }, [selection, selected, pairedPin, profileScope]);
  const unavailableDialogueBackend = selection?.kind === "dialogue"
    ? unavailableRemoteDialogueBackend(snapshot.backends, snapshot.settings.backendSettings, selection.backendId) : undefined;
  const backend = selection?.kind === "dialogue"
    ? eligibleDialogueBackends.find((candidate) => candidate.id === selection.backendId) ?? unavailableDialogueBackend
    : snapshot.backends.find((candidate) => candidate.id === selected?.backendId);
  const suggestionCatalogRuntimeSessionId = snapshot.sessions.find((item) => item.backendId === backend?.id
    && item.runtimeAttached === true && item.state !== "closed" && !item.archived
    && (selection?.kind === "target" ? item.targetId === selection.targetId : item.projectId === undefined))?.id;
  const suggestionContextKey = selection === undefined ? undefined : newSessionSuggestionContext(controller, snapshot, selection, recommendationReturn?.pending.runtimeSessionId);
  const suggestionContextRef = useRef(suggestionContextKey); suggestionContextRef.current = suggestionContextKey;
  const extensionSuggestions = useNewSessionExtensionSuggestions(controller, suggestionContextKey, suggestionCatalogRuntimeSessionId, snapshot.extensionCatalogRevision, selected?.id);
  const applicableExtensionSuggestions = useMemo(() => backend === undefined ? [] : extensionSuggestions.extensions.filter((entry) =>
    extensionSuggestionApplicable(entry, { backendId: backend.id, ...(selected === undefined ? {} : { targetId: selected.id }), resources: snapshot.resources })
  ), [extensionSuggestions.extensions, backend?.id, selected?.id, snapshot.resources]);
  const hostUiReview = applicableExtensionSuggestions.find(needsExtensionControlReview);
  useLayoutEffect(() => {
    recommendationFlightRef.current = undefined;
    setRecommendationBusy(false);
    setSuggestionPreview(undefined);
  }, [suggestionContextKey]);
  const workspace = selected === undefined ? undefined : snapshot.workspaces.find((candidate) => candidate.id === selected.workspaceId);
  const targetStaticReady = selection?.kind === "target"
    && selected !== undefined
    && activeTargets.some((target) => target.id === selected.id)
    && backend !== undefined
    && workspace !== undefined
    && selected.error === undefined;
  const targetStaticUnavailableReason = selection?.kind !== "target"
    ? undefined
    : selected === undefined
      ? t("newTask.projectUnavailable")
      : selected.archived
        ? t("newTask.projectArchived")
        : selected.error
        ?? (workspace === undefined
          ? t("newTask.workspaceMetadataUnavailable")
          : !activeTargets.some((target) => target.id === selected.id)
            ? t("newTask.backendUnavailable")
            : undefined);
  const workspacePreparationScope = useMemo<object | undefined>(() => {
    if (!hydrated || hydratedProfileScope !== profileScope || !targetStaticReady
      || controller.state.connectionState !== "connected" || voiceRoot === undefined) return undefined;
    return {
      profileScope,
      targetId: selected.id,
      targetRevision: selected.revision,
      backendId: backend.id,
      backendInstanceGeneration: backend.instanceGeneration,
      workspaceId: workspace.id,
      workspaceRevision: workspace.revision,
      ownerDocument: voiceRoot.ownerDocument
    };
  }, [
    backend?.id,
    backend?.instanceGeneration,
    controller.state.connectionState,
    hydrated,
    hydratedProfileScope,
    profileScope,
    selected?.id,
    selected?.revision,
    targetStaticReady,
    voiceRoot?.ownerDocument,
    workspace?.id,
    workspace?.revision
  ]);
  const workspacePreparationCurrent = workspacePreparationScope !== undefined
    && workspacePreparationOwnerScope === workspacePreparationScope;
  const workspacePreparationLoading = workspacePreparationScope !== undefined
    && (!workspacePreparationCurrent || workspacePreparationState === "loading");
  const targetWorkspaceReady = workspacePreparationCurrent && workspacePreparationState === "ready";
  const currentWorkspacePreparationError = workspacePreparationCurrent && workspacePreparationState === "error"
    ? workspacePreparationError
    : undefined;
  const offlineTargetReady = targetStaticReady && taskQueue?.canQueue(selection) === true;
  const offlineDialogueReady = selection?.kind === "dialogue" && backend !== undefined && unavailableDialogueBackend === undefined
    && taskQueue?.canQueue(selection) === true;
  const usableWorkspace = targetWorkspaceReady || offlineTargetReady ? workspace : undefined;
  const workspacePathStyle = workspacePathStyleForRoot(usableWorkspace?.serverPath);
  const workspaceIdRef = useRef(usableWorkspace?.id); workspaceIdRef.current = usableWorkspace?.id;
  const discoveryAvailability = nativeSessionDiscoveryAvailability(selected === undefined ? undefined : backend?.capabilities);
  const canDiscover = discoveryAvailability.visible;
  const canAttach = discoveryAvailability.attachEnabled;
  const nativeDiscoveryScope = useMemo<object | undefined>(() => {
    if (!hydrated || hydratedProfileScope !== profileScope || startKind !== "attach"
      || selected === undefined || backend === undefined || !canDiscover || !targetWorkspaceReady
      || controller.state.connectionState !== "connected" || voiceRoot === undefined) return undefined;
    return {
      profileScope,
      targetId: selected.id,
      targetRevision: selected.revision,
      backendId: backend.id,
      backendInstanceGeneration: backend.instanceGeneration,
      discoverySupported: canDiscover,
      resumeSupported: canAttach,
      ownerDocument: voiceRoot.ownerDocument
    };
  }, [
    backend?.id,
    backend?.instanceGeneration,
    canAttach,
    canDiscover,
    controller.state.connectionState,
    hydrated,
    hydratedProfileScope,
    profileScope,
    selected?.id,
    selected?.revision,
    startKind,
    targetWorkspaceReady,
    voiceRoot?.ownerDocument
  ]);
  const nativeDiscoveryCurrent = nativeDiscoveryScope !== undefined && nativeDiscoveryOwnerScope === nativeDiscoveryScope;
  const currentNativeSessions = nativeDiscoveryCurrent ? nativeSessions : [];
  const currentNativeDiscoveryState = nativeDiscoveryCurrent ? nativeDiscoveryState : "idle";
  const currentNativeLoading = nativeDiscoveryScope !== undefined && (!nativeDiscoveryCurrent || nativeLoading);
  const currentNativeError = nativeDiscoveryCurrent ? nativeError : undefined;
  const currentNativeSelectionWarning = nativeDiscoveryCurrent ? nativeSelectionWarning : undefined;
  const selectedNativeSession = currentNativeSessions.find((candidate) => candidate.reference === nativeReference);
  const externalHistorySelected = startKind === "attach" && selectedNativeSession?.externalHistory === true;
  const nativeSelectionReady = currentNativeDiscoveryState === "ready"
    && canAttach
    && selectedNativeSession !== undefined
    && selectedNativeSession.state !== "error"
    && selectedNativeSession.boundSessionId === undefined;
  const execution = resolveNewSessionExecutionOptions(backend, snapshot.models, modelKey);
  const unifiedModels = snapshot.models.filter((model) => eligibleDialogueBackends.some((candidate) =>
    candidate.id === model.backendId && candidate.capabilities.get("model.switch")?.supported === true
      && !((selected?.remoteWorkspace ?? workspace?.remoteWorkspace)?.kind === "ssh"
        && candidate.capabilities.get("model.remote_execution")?.supported === true)));
  const modelSelection = backend === undefined ? undefined : modelSelectionFor(backend.id, modelKey);
  const catalogSelectedModel = execution.selectedModel ?? snapshot.models.find((model) => model.backendId === backend?.id
    && modelKeyFor(model.providerId, model.modelId) === modelKey);
  const selectedModel = catalogSelectedModel?.source?.grouped ? { ...catalogSelectedModel, available: false } : catalogSelectedModel;
  const appDefault = useAppDefaultModelPreference(pickerOwnerId).current;
  const appDefaultKey = JSON.stringify([pickerOwnerId, appDefault]);
  const observedAppDefault = useRef(appDefaultKey);
  const remoteAppDefaultRef = useRef<AppDefaultModelRouteValue | undefined>(undefined);
  const pickerBackendDefaults = snapshot.settings.backendSettings.find((settings) => settings.backendId === backend?.id);
  const pickerDefaultModel = pickerBackendDefaults?.model === undefined
    ? backend === undefined ? undefined : suggestions.byBackend.get(backend.id)
    : execution.availableModels.find((model) =>
        model.providerId === pickerBackendDefaults.model?.providerId && model.modelId === pickerBackendDefaults.model.modelId);
  const pickerDefaultSelection: ModelPickerSelection | undefined = pickerDefaultModel === undefined ? undefined : {
    backendId: pickerDefaultModel.backendId,
    providerId: pickerDefaultModel.providerId,
    modelId: pickerDefaultModel.modelId,
    ...(pickerBackendDefaults?.model?.effort !== undefined && pickerDefaultModel.efforts.includes(pickerBackendDefaults.model.effort)
      ? { effort: pickerBackendDefaults.model.effort }
      : defaultModelEffort(pickerDefaultModel) === undefined ? {} : { effort: defaultModelEffort(pickerDefaultModel) }),
    fastMode: resolveModelSpeed(pickerDefaultModel, pickerBackendDefaults?.model?.fastMode, execution.fastModeSupported)
  };
  const taskModelsApi = controller.providerGroups?.taskModels;
  const taskModelGroupScope = JSON.stringify([profileScope, controller.state.connectionGeneration]);
  const taskModelGroupsAllowed = snapshot.settings.taskModelGroupsAvailable === true
    && taskModelsApi !== undefined && contactsDraft === undefined && startKind === "fresh"
    && (selection?.kind === "dialogue" || selected?.trusted === true && selected.remoteWorkspace === undefined);
  useEffect(() => {
    if (controller.state.connectionState !== "connected" || !taskModelsApi || !taskModelGroupsAllowed) return;
    const request = new AbortController();
    void taskModelsApi.list(request.signal, false, true).then(value => {
      if (!request.signal.aborted) setTaskModelGroupList({ scope: taskModelGroupScope, value });
    }).catch(() => {
      if (!request.signal.aborted) setTaskModelGroupList(undefined);
    });
    return () => request.abort();
  }, [controller.state.connectionState, taskModelsApi, taskModelGroupsAllowed, taskModelGroupScope]);
  const groupList = taskModelGroupsAllowed && taskModelGroupList?.scope === taskModelGroupScope ? taskModelGroupList.value : undefined;
  const quotaLabels = useSubscriptionQuotas(controller.state.connectionState === "connected" ? groupList?.quotas : undefined, controller.state.effectiveLocale);
  const selectableGroups = groupList && selectableTaskModelGroupConfig(groupList)?.groups;
  const targetModelGroup = selectableGroups?.find(group => group.groupId === taskModelGroupId);
  const selectedGroupId = targetModelGroup?.groupId ?? (groupList?.config && taskModelGroupId?.startsWith(automaticTaskProviderGroupPrefix) ? taskModelGroupId : undefined);
  const groupRevision = groupList?.config?.revision;
  const groupHasImages = attachments.some(attachment => attachment.kind === "image") || browserComments.length > 0;
  const groupPreviewKey = JSON.stringify([taskModelGroupScope, selectedGroupId, groupRevision?.toString(), groupHasImages]);
  const groupPreview = taskModelGroupPreview?.key === groupPreviewKey ? taskModelGroupPreview.value : undefined;
  useEffect(() => {
    if (controller.state.connectionState !== "connected" || !taskModelsApi || !selectedGroupId || groupRevision === undefined) return;
    const request = new AbortController();
    void taskModelsApi.preview({ groupId: selectedGroupId, expectedRevision: groupRevision, hasImages: groupHasImages }, request.signal)
      .then(value => { if (!request.signal.aborted) setTaskModelGroupPreview({ key: groupPreviewKey, value }); }).catch(() => undefined);
    return () => request.abort();
  }, [controller.state.connectionState, taskModelsApi, selectedGroupId, groupRevision, groupHasImages, groupPreviewKey]);
  const groupVisionCandidate = targetModelGroup?.preferVisionWithImages !== true ? undefined : groupList?.sources.find(source =>
    source.available && source.supportsImages && targetModelGroup.candidates.some(candidate => !candidate.disabled
      && candidate.source?.sourceKey === source.source?.sourceKey && candidate.source?.modelId === source.source?.modelId));
  const mediaGroupSource = groupPreview?.selected?.supportsImages ? groupPreview.selected : !groupHasImages && groupVisionCandidate
    ? groupVisionCandidate : groupPreview?.selected;
  const mediaBackend = snapshot.backends.find(item => item.id === mediaGroupSource?.source?.backendId) ?? backend;
  const mediaImages = mediaGroupSource?.supportsImages ?? selectedModel?.supportsImages;
  const attachmentPolicy = useMemo(
    () => resolveComposerAttachmentPolicy(mediaBackend, mediaImages),
    [mediaBackend, mediaImages]
  );
  const mentionCapability = backend?.capabilities.get("input.mention");
  const trustedLocalWorkspace = usableWorkspace?.trusted === true && usableWorkspace.remoteWorkspace === undefined;
  const mentionPolicy = useMemo(() => resolveComposerMentionPolicy(mentionCapability, trustedLocalWorkspace), [mentionCapability, trustedLocalWorkspace]);
  const mentionPolicyRef = useRef(mentionPolicy); mentionPolicyRef.current = mentionPolicy;
  // A new task has no live runtime resource or Artifact inventory, but it can quote an existing task.
  const canMention = mentionPolicy.files || mentionPolicy.directories || mentionPolicy.sessions;
  const workspaceMentionNavigation = mentionPolicy.files || mentionPolicy.directories;
  const matchingWorkspaceMentionIndex = mentionPolicy.files && workspaceMentionIndex?.workspaceId === usableWorkspace?.id
    ? workspaceMentionIndex
    : undefined;
  const mentionItems = canMention
    ? composerMentionItems(
        mentionPolicy.files ? usableWorkspace?.entries ?? [] : [],
        usableWorkspace?.id,
        matchingWorkspaceMentionIndex?.paths ?? [],
        mentionPolicy.sessions ? snapshot.sessions.filter((session): session is SessionView => session.state !== "closed") : []
      )
    : [];
  const inlineMentionCatalogItems = useMemo(
    () => composerMentionCatalog(
      workspaceMentionNavigation ? usableWorkspace?.entries ?? [] : [],
      usableWorkspace?.id,
      [],
      matchingWorkspaceMentionIndex?.paths ?? [],
      [],
      mentionPolicy.sessions ? snapshot.sessions : [],
      undefined,
      workspacePathStyle
    ).filter((item) => item.kind === "directory"
      || item.kind === "file" && mentionPolicy.files
      || item.kind === "session" && mentionPolicy.sessions),
    [matchingWorkspaceMentionIndex?.paths, mentionPolicy.files, mentionPolicy.sessions, snapshot.sessions, usableWorkspace?.entries, usableWorkspace?.id, workspaceMentionNavigation, workspacePathStyle]
  );
  const inlineMentionProviderState = useMemo<ComposerMentionProviderState>(
    () => matchingWorkspaceMentionIndex?.status === "loading"
      ? { kind: "loading", items: inlineMentionCatalogItems, truncated: matchingWorkspaceMentionIndex.truncated }
      : matchingWorkspaceMentionIndex?.status === "error"
        ? {
            kind: "error",
            message: matchingWorkspaceMentionIndex.error ?? t("composer.mentionLoadFailed"),
            items: inlineMentionCatalogItems,
            truncated: matchingWorkspaceMentionIndex.truncated
          }
        : { kind: "ready", items: inlineMentionCatalogItems, truncated: matchingWorkspaceMentionIndex?.truncated ?? false },
    [inlineMentionCatalogItems, matchingWorkspaceMentionIndex, t]
  );
  const inlineMentionResults = useMemo(
    () => resolveComposerMentionResults(inlineMentionProviderState, inlineMentionActivation?.query ?? "", undefined, workspacePathStyle),
    [inlineMentionActivation?.query, inlineMentionProviderState, workspacePathStyle]
  );
  const mentionItemCount = mentionPolicy.directories
    ? inlineMentionCatalogItems.filter((item) => item.disabled !== true).length
    : mentionItems.length;
  useEffect(() => {
    const current = inlineMentionResults.items[inlineMentionActiveIndex];
    if (current !== undefined && current.disabled !== true) return;
    setInlineMentionActiveIndex(firstEnabledComposerMentionIndex(inlineMentionResults.items));
  }, [inlineMentionActiveIndex, inlineMentionResults.items]);
  const knownWorkspacePaths = useMemo(() => usableWorkspace === undefined
    ? []
    : [...new Set([
        ...workspaceEntryPaths(usableWorkspace.entries),
        ...(matchingWorkspaceMentionIndex?.paths ?? [])
      ])], [matchingWorkspaceMentionIndex?.paths, usableWorkspace]);
  const directoryPasteWorkspaceId = trustedLocalWorkspace && mentionPolicy.directories
    && mentionCapability?.options.includes("workspace_directory_local") ? usableWorkspace?.id : undefined;
  const directoryPaste = useMemo(() => directoryPasteWorkspaceId === undefined ? undefined : {
    workspaceId: directoryPasteWorkspaceId,
    listEntries: (parent: string) => controllerRef.current.listWorkspaceEntries(directoryPasteWorkspaceId, parent, { includeHidden: true })
  }, [directoryPasteWorkspaceId, preparationOwner, selectionKey, snapshot.generation, usableWorkspace?.serverPath]);
  const globalCommands = snapshot.commands.filter((command) => command.sessionId === undefined);
  const availableGlobalCommands = backend?.capabilities.get("runtime.commands")?.supported === true
    ? globalCommands
    : [];
  const learnCommandSupported = controller.state.connectionState === "connected"
    && targetStaticReady
    && targetWorkspaceReady
    && resourceKindsForBackend(backend).includes("skill");
  const goalCommandSupported = controller.state.connectionState === "connected"
    && backend?.health !== "unavailable"
    && backend?.capabilities.get("input.text")?.supported === true
    && (selection?.kind === "dialogue" || targetStaticReady && targetWorkspaceReady);
  const personalDevelopmentSupported = controller.state.connectionState === "connected"
    && controller.state.activeProfile?.managedLocal === true
    && selected?.remoteWorkspace === undefined
    && globalThis.window.jokoDesktop?.capabilities.includes("development.personal") === true;
  const commandOptions = { learnSupported: learnCommandSupported, goalSupported: goalCommandSupported, personalDevelopmentSupported } as const;
  const commandItems = composerCommandItems(availableGlobalCommands, commandOptions);
  const commandCatalogKey = commandItems.map((item) => `${item.id}\u0000${item.value}\u0000${item.meta}`).join("\u0001");
  const directoryAccess = extraDirectoryAccessChoices(backend);
  const selectableExtraDirectories = snapshot.extraDirectories.filter(directory => directory.workspaceId === usableWorkspace?.id
    && directory.trusted && directoryAccess.includes(directory.access));
  const canSelectExtraDirectories = usableWorkspace !== undefined && directoryAccess.length > 0;
  const canUseAddMenu = goalCommandSupported || attachmentPolicy.images || attachmentPolicy.files || canMention || commandItems.length > 0
    || canSelectExtraDirectories && selectableExtraDirectories.length > 0;
  const supportsWorktreeWorkspaceSummary = typeof controller.getTargetWorktreeWorkspaceSummary === "function";
  const worktreeConnection = JSON.stringify([pairedPin, controller.state.connectionGeneration]);
  const worktreeHydrationOwner = useRef({ profileScope, connection: worktreeConnection });
  const worktreeProjectFor = (target: typeof selected) => JSON.stringify([
    profileScope, pairedPin, target?.id, target?.revision?.toString(), target?.workspaceId
  ]);
  const worktreeProject = worktreeProjectFor(selected);
  const worktreeOwnerKeyFor = (target: typeof selected) => JSON.stringify([worktreeConnection, worktreeProjectFor(target)]);
  const worktreeOwnerKey = worktreeOwnerKeyFor(selected);
  useEffect(() => () => {
    if (!sourceWrite.current && !defaultWrite.current) return;
    defaultWrite.current?.abort();
    defaultWrite.current = undefined;
    sourceWrite.current?.abort();
    sourceWrite.current = undefined;
    worktreePreferenceSavingRef.current = false;
    setWorktreePreferenceSaving(false);
  }, [worktreeOwnerKey, hydrationRevision, startKind]);
  // A local draft owns a preference, not a probe result. Keep it through workspace
  // preparation and retries, but never borrow it for a different connection or Target.
  const worktreeCandidate = selected !== undefined && startKind === "fresh" && selected.remoteWorkspace === undefined
    && (workspace === undefined || workspace.kind === "userProject");
  const worktreeApplicable = worktreeCandidate && usableWorkspace !== undefined;
  const ownsWorktreeState = worktreeApplicable && worktreeAuthority === worktreeOwnerKey;
  const currentWorktreeChoice = worktreeCandidate && worktreeChoice?.owner === worktreeOwnerKey ? worktreeChoice : undefined;
  const worktreeSourceRef = currentWorktreeChoice?.sourceRef;
  // The branch list belongs to a connection. A draft's checkout scope must
  // survive a reconnect to that exact project until its revision is checked.
  const sparseProfile = worktreeCandidate && worktreeChoice?.project === worktreeProject ? worktreeChoice.sparseProfile : undefined;
  const refreshWorktreeRemote = currentWorktreeChoice?.refreshRemote === true;
  const wtExistingWorktree = ownsWorktreeState ? storedExistingWorktree : undefined;
  const wtOneOff = ownsWorktreeState && storedOneOff;
  const wtUseMainOnce = ownsWorktreeState && storedUseMainOnce;
  const currentWorktreeProbe = ownsWorktreeState && worktreeProbe?.targetId === selected?.id
    ? worktreeProbe
    : undefined;
  const currentWorktreeSummary = supportsWorktreeWorkspaceSummary && ownsWorktreeState && worktreeSummary?.targetId === selected?.id
    ? worktreeSummary
    : undefined;
  const linkedCheckoutToRestore = retainedLinkedCheckout?.owner === worktreeOwnerKey ? retainedLinkedCheckout : undefined;
  useEffect(() => {
    if (!linkedCheckoutToRestore || !currentWorktreeSummary) return;
    const checkout = currentWorktreeSummary.linkedWorktrees.find(item => item.worktreeKey === linkedCheckoutToRestore.worktreeKey);
    if (!checkout || linkedCheckoutToRestore.branch && checkout.branch !== linkedCheckoutToRestore.branch) {
      setWorktreeError(checkout ? t("worktreeBar.branchDrifted", { expected: linkedCheckoutToRestore.branch,
        actual: checkout.branch || t("worktreeBar.detachedHead") }) : t("newTask.outbox.linkedCheckoutUnavailable"));
      return;
    }
    setWtExistingWorktree(checkout);
    setRetainedLinkedCheckout(undefined);
    setWorktreeError(undefined);
  }, [linkedCheckoutToRestore, currentWorktreeSummary, t]);
  // A registered subdirectory owns its task mode. The enclosing Git root
  // owns the sparse profile catalog, which can span several projects.
  const projectWorktreeKey = worktreeCandidate && workspace?.targetId === selected.id
    ? worktreePreferenceKey(pairedPin, workspace.serverPath) : "";
  const computerDefault = currentWorktreeProbe?.checkoutDefault;
  const projectWorktreeMode = projectWorktreeOverride(controller.state.preferences, projectWorktreeKey);
  const inheritedMode = computerDefault && inheritedCheckoutMode(computerDefault,
    currentWorktreeProbe.onDemandAvailable === true && !selectedGroupId && !extraDirectoryIds.length && !mentions.length, "directory");
  const heldMode = heldCheckout?.owner === worktreeOwnerKey ? heldCheckout.mode : undefined;
  const checkoutMode = projectWorktreeMode ?? heldMode ?? inheritedMode ?? "main";
  const worktreeEnabled = pendingIsolation?.owner === worktreeOwnerKey
    ? pendingIsolation.enabled : checkoutMode !== "main";
  const worktreeEligible = currentWorktreeProbe?.eligibility === "eligible";
  const worktreeCatalogReady = worktreeEligible && !worktreeLoading && worktreeError === undefined;
  const worktreeSourceMissing = worktreeCatalogReady && worktreeSourceRef !== undefined
    && !worktreeSources.some(source => source.ref === worktreeSourceRef);
  const suggestedWorktreeSource = worktreeSources.find(source => source.current) ?? worktreeSources[0];
  const worktreeConfirmedIneligible = currentWorktreeProbe !== undefined
    && worktreeEligibilityConfirmsPlainTask(currentWorktreeProbe.eligibility);
  const worktreeProbeNeedsRetry = currentWorktreeProbe?.eligibility === "unsafe"
    || currentWorktreeProbe?.eligibility === "unavailable";
  const worktreeMode: NewTaskWorktreeMode = supportsWorktreeWorkspaceSummary
    ? resolveNewTaskWorktreeMode({
        projectWorktreeEnabled: worktreeEnabled,
        wtExistingWorktree,
        wtOneOff,
        wtUseMainOnce
      })
    : (worktreeEnabled ? "new" : "main");
  const worktreeIsolationRequested = worktreeMode === "new" || worktreeMode === "oneoff";
  const worktreeRequested = worktreeApplicable && worktreeIsolationRequested;
  const effectiveWorktreeEnabled = worktreeRequested && worktreeEligible;
  const onDemand = worktreeRequested && !worktreeConfirmedIneligible && worktreeMode === "new"
    && checkoutMode === "on-demand";
  const canDeferCheckout = currentWorktreeProbe?.onDemandAvailable === true && !selectedGroupId && !wtExistingWorktree
    && !wtOneOff && !wtUseMainOnce && !linkedCheckoutToRestore;
  const onDemandUnavailable = onDemand && (worktreeCatalogReady && !canDeferCheckout
    || selectedGroupId !== undefined || extraDirectoryIds.length > 0 || mentions.length > 0 || text.trimStart().startsWith("/"));
  const worktreeProfileMissing = worktreeRequested && (worktreeCatalogReady
    ? sparseProfileUnavailable(currentWorktreeProbe?.sparseProfiles, sparseProfile)
    : !!sparseProfile && worktreeConfirmedIneligible);
  const worktreePreferenceRelevant = worktreeApplicable && !worktreeConfirmedIneligible;
  const showWorktreeControls = ownsWorktreeState && worktreePreferenceRelevant && (supportsWorktreeWorkspaceSummary || worktreeEnabled || worktreeEligible);
  const worktreeClutterSnoozed = selected !== undefined && isWorktreeClutterSnoozed(controller.state.preferences, selected.id);

  const inlineMentionPaletteScope = useMemo(() => ({}), [
    profileScope,
    selectionKey,
    backend?.id,
    backend?.instanceGeneration,
    workspace?.id,
    workspace?.revision,
    voiceRoot?.ownerDocument
  ]);
  useLayoutEffect(() => {
    const retire = (): void => {
      inlineMentionActivationRef.current = undefined;
      suppressedInlineMentionFromRef.current = undefined;
      setInlineMentionActivation(undefined);
      setPalette((current) => current === "mention" ? undefined : current);
    };
    retire();
    const ownerWindow = voiceRoot?.ownerDocument.defaultView;
    ownerWindow?.addEventListener("pagehide", retire);
    return () => {
      ownerWindow?.removeEventListener("pagehide", retire);
      inlineMentionActivationRef.current = undefined;
      suppressedInlineMentionFromRef.current = undefined;
    };
  }, [inlineMentionPaletteScope, voiceRoot?.ownerDocument.defaultView]);
  const commandPaletteScope = useMemo(() => ({}), [
    profileScope,
    selectionKey,
    backend?.id,
    backend?.instanceGeneration,
    commandCatalogKey,
    voiceRoot?.ownerDocument
  ]);
  useLayoutEffect(() => {
    const retire = (): void => {
      commandActivationRef.current = undefined;
      commandComposingRef.current = false;
      suppressedCommandFromRef.current = undefined;
      setCommandActivation(undefined);
      setPalette((current) => current === "commands" ? undefined : current);
    };
    retire();
    const ownerWindow = voiceRoot?.ownerDocument.defaultView;
    ownerWindow?.addEventListener("pagehide", retire);
    return () => {
      ownerWindow?.removeEventListener("pagehide", retire);
      commandActivationRef.current = undefined;
      commandComposingRef.current = false;
      suppressedCommandFromRef.current = undefined;
    };
  }, [commandPaletteScope, voiceRoot?.ownerDocument.defaultView]);
  const permissionModesKey = execution.permissionModes.join("\u0000");
  const fullAccessConfirmationScope = useMemo(() => ({}), [
    profileScope,
    selectionKey,
    backend?.id,
    backend?.instanceGeneration,
    permissionModesKey,
    voiceRoot?.ownerDocument
  ]);
  const fullAccessConfirmationScopeRef = useRef(fullAccessConfirmationScope);
  fullAccessConfirmationScopeRef.current = fullAccessConfirmationScope;
  const retireFullAccessConfirmation = useCallback((candidate?: FullAccessConfirmation): void => {
    const current = fullAccessConfirmationRef.current;
    if (candidate !== undefined && current !== candidate) return;
    fullAccessConfirmationRef.current = undefined;
    setFullAccessConfirmation((pending) => candidate === undefined || pending === candidate ? undefined : pending);
  }, []);
  useLayoutEffect(() => {
    retireFullAccessConfirmation();
    const ownerWindow = voiceRoot?.ownerDocument.defaultView;
    const retire = (): void => retireFullAccessConfirmation();
    ownerWindow?.addEventListener("pagehide", retire);
    return () => {
      ownerWindow?.removeEventListener("pagehide", retire);
      fullAccessConfirmationRef.current = undefined;
    };
  }, [fullAccessConfirmationScope, retireFullAccessConfirmation, voiceRoot?.ownerDocument.defaultView]);
  const voiceOwnerKey = `${profileScope}\u0000${selectionKey}\u0000${startKind}`;
  const voiceDictionaryLearning = useVoiceDictionaryLearning({
    controller,
    ownerKey: voiceOwnerKey,
    enabled: hydrated && !submitting && snapshot.settings.voiceInput.refinementEnabled
  });
  const voice = useDraftVoiceInput({
    controller,
    ownerKey: voiceOwnerKey,
    root: voiceRoot,
    enabled: hydrated && !submitting && controller.state.connectionState === "connected",
    t,
    focus: () => {
      richEditorRef.current?.focus();
      const editor = voiceRoot?.querySelector<HTMLElement>(".composer-rich-editor__content") ?? null;
      if (voiceCaretRef.current !== undefined) setComposerCaretTextOffset(editor, editor?.ownerDocument.getSelection() ?? null, voiceCaretRef.current);
    },
    capture: () => {
      voiceDictionaryLearning.clear();
      commandActivationRef.current = undefined;
      setCommandActivation(undefined);
      setPalette(undefined);
      const sourceDocument = editorDocumentRef.current;
      const editor = composerRootRef.current?.querySelector<HTMLElement>(".composer-rich-editor__content") ?? null;
      const fence = createVoiceDraftFence({ sessionId: voiceOwnerKey, revision: 0, text: textRef.current, selection: composerSelectionTextRange(editor, editor?.ownerDocument.getSelection() ?? null) });
      return (transcript, rawTranscriptText) => {
        if (editorDocumentRef.current !== sourceDocument) return undefined;
        const applied = applyVoiceDraftResult({ fence, sessionId: voiceOwnerKey, revision: 0, document: sourceDocument, text: textRef.current, transcript });
        if (!applied.applied) return undefined;
        const nextRanges = remapComposerInlineMentionReplacement(inlineMentionRangesRef.current, fence.from, fence.to, applied.caret - fence.from);
        replaceMentions(composerMentionsFromRanges(mentionsRef.current, nextRanges), nextRanges);
        editorDocumentRef.current = applied.document;
        textRef.current = applied.text;
        setEditorDocument(applied.document);
        setText(applied.text);
        if (applied.text.trim() !== "") updateVoiceDictation(true);
        voiceDictionaryLearning.track(createVoiceInsertedEditTracker({
          fence,
          insertedText: transcript,
          ...(rawTranscriptText === undefined ? {} : { rawTranscriptText })
        }), voiceOwnerKey);
        voiceCaretRef.current = applied.caret;
        return applied;
      };
    }
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const latest = latestDraftRef.current;
      if (!submittingRef.current && latest !== undefined) {
        void enqueueNewSessionDraftSave(draftSaveChainRef, { current: latest.controller }, latest.draft, latest.paired).catch(() => undefined);
      }
      revokeAttachments(attachmentsRef.current);
      revokeBrowserCommentPreviews(browserCommentsRef.current);
    };
  }, []);

  useEffect(() => {
    if (workspacePreparationScope === undefined || selected === undefined) {
      setWorkspacePreparationOwnerScope(undefined);
      setWorkspacePreparationState("idle");
      setWorkspacePreparationError(undefined);
      return;
    }
    const ownerScope = workspacePreparationScope;
    const targetId = selected.id;
    const targetRevision = selected.revision;
    const sourceController = controllerRef.current;
    const requestController = new AbortController();
    let current = true;
    setWorkspacePreparationOwnerScope(ownerScope);
    setWorkspacePreparationState("loading");
    setWorkspacePreparationError(undefined);
    void sourceController.prepareTargetWorkspace(targetId, targetRevision, requestController.signal).then(() => {
      if (!current || requestController.signal.aborted) return;
      setWorkspacePreparationState("ready");
    }).catch((cause: unknown) => {
      if (!current || requestController.signal.aborted) return;
      setWorkspacePreparationError(messageOf(cause));
      setWorkspacePreparationState("error");
    });
    return () => {
      current = false;
      requestController.abort();
    };
  }, [selected?.id, selected?.revision, workspacePreparationRevision, workspacePreparationScope]);

  useEffect(() => {
    if (!mentionPolicy.files || usableWorkspace === undefined) {
      setWorkspaceMentionIndex(undefined);
      return;
    }
    const requestController = new AbortController();
    const workspaceId = usableWorkspace.id;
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
  }, [mentionPolicy.files, t, usableWorkspace?.id, usableWorkspace?.revision, workspaceMentionReload]);

  useEffect(() => {
    let cancelled = false;
    const requestController = new AbortController();
    const hydrationOwnerScope = profileScope;
    setHydrated(false);
    lastSavedDraftRef.current = undefined;
    queuedEmptyDocumentRef.current = undefined;
    setHydratedProfileScope(undefined);
    setPairedHydration(undefined);
    contactsDialogueRef.current = undefined;
    setContactsTrust(undefined);
    setRecommendationReturn(undefined);
    setRecommendationRetry(false);
    setRecommendationRestored(false);
    setWorktreeAuthority(undefined);
    setWtExistingWorktree(undefined);
    setRetainedLinkedCheckout(undefined);
    setWtOneOff(false);
    setWtUseMainOnce(false);
    setWorktreeSummary(undefined);
    setDraftError(undefined);
    remoteAppDefaultRef.current = undefined;
    setSelection(requestedSelection ?? defaultNewSessionSelection(activeTargets, eligibleDialogueBackends,
      readAppDefaultModelPreference(controllerRef.current.state.activeProfile?.serverId).current?.backendId ?? suggestedDialogue));
    if (!contactsOwnerCurrent) {
      setDraftError(translatorRef.current("contacts.organizeOriginalNode"));
      return;
    }
    void (async () => {
      const pendingReader = contactsDraft === undefined && typeof controllerRef.current.readPendingExtensionUse === "function"
        ? controllerRef.current.readPendingExtensionUse()
        : Promise.resolve(undefined);
      const activeServerId = controllerRef.current.state.activeProfile?.serverId;
      const remoteDefaultReader = controllerRef.current.state.connectionState === "connected"
        && typeof controllerRef.current.appDefaultModelUi?.getAppDefaultModel === "function"
        && !isAppDefaultModelBridgeOwner(activeServerId)
        ? controllerRef.current.appDefaultModelUi.getAppDefaultModel(requestController.signal)
        : Promise.resolve(undefined);
      const [draftResult, pendingResult, suggestionResult, remoteDefaultResult] = await Promise.allSettled([
        controllerRef.current.readNewSessionDraft(),
        pendingReader,
        recommendationNonce === undefined ? Promise.resolve(undefined) : controllerRef.current.readPendingExtensionSuggestion(recommendationNonce),
        remoteDefaultReader
      ]);
      if (cancelled) return;
      if (remoteDefaultResult.status === "fulfilled" && remoteDefaultResult.value?.current !== undefined) {
        remoteAppDefaultRef.current = remoteDefaultResult.value.current;
      }
      if (draftResult.status === "fulfilled") lastSavedDraftRef.current = draftResult.value;
      const suggestion = suggestionResult.status === "fulfilled" ? suggestionResult.value : undefined;
      const draft = suggestion?.draft ?? (draftResult.status === "fulfilled" ? draftResult.value : undefined);
      const restoredPreparation = contactsDraft === undefined ? draft?.preparation : undefined;
      preparationRef.current = restoredPreparation; setPreparation(restoredPreparation);
      if (contactsDraft !== undefined && draftResult.status === "fulfilled") {
        contactsDialogueRef.current = draft?.contactsDialogue ?? {
          requestId: randomUuid(), name: translatorRef.current("contacts.organizeTaskName")
        };
      }
      setPrewarmInputIntent(false);
      const pending = recommendationNonce === undefined && pendingResult.status === "fulfilled" ? pendingResult.value : undefined;
      let readySuggestion: PendingExtensionSuggestionView | undefined;
      let hydrationError = draftResult.status === "rejected"
        ? messageOf(draftResult.reason)
        : pendingResult.status === "rejected" ? messageOf(pendingResult.reason) : undefined;
      if (recommendationNonce !== undefined) {
        if (suggestionResult.status === "rejected") {
          hydrationError = messageOf(suggestionResult.reason);
          setRecommendationRetry(true);
        } else if (suggestion === undefined || suggestion.phase !== "ready"
          || pendingExtensionSuggestionContext(controllerRef.current, snapshot, suggestion) !== suggestion.contextKey) {
          hydrationError = translatorRef.current("extensions.recommendationExpired");
          if (suggestion !== undefined) await controllerRef.current.compareAndSetPendingExtensionSuggestion(suggestion);
        } else readySuggestion = suggestion;
      }
      const preferredBackend = (remoteAppDefaultRef.current
        ?? readAppDefaultModelPreference(controllerRef.current.state.activeProfile?.serverId).current)?.backendId ?? suggestedDialogue;
      const restoredSelection = draft === undefined
        ? requestedSelection ?? defaultNewSessionSelection(activeTargets, eligibleDialogueBackends, preferredBackend)
        : requestedSelection
          ?? (draft.selection.kind === "unselected"
            ? undefined
            : draft.selection.kind === "target"
              ? contactsDraft === undefined ? draft.selection : undefined
              : parseNewSessionSelection(newSessionSelectionValue(draft.selection), projectTargets, eligibleDialogueBackends)
                ?? (contactsDraft === undefined && unavailableRemoteDialogueBackend(snapshot.backends, snapshot.settings.backendSettings,
                  draft.selection.backendId) ? draft.selection : undefined))
          ?? defaultNewSessionSelection(activeTargets, eligibleDialogueBackends, preferredBackend);
      const restored = draft === undefined || restoredSelection === undefined
        ? undefined
        : { ...draft, selection: restoredSelection };
      const initialPrompt = contactsDialogueRef.current === undefined ? "" : translatorRef.current("contacts.organizePrompt");
      let restoredDocument = normalizeComposerDocument(draft?.editorDocument, draft?.text ?? initialPrompt);
      let restoredText = composerDocumentPlainText(restoredDocument);
      const restoredMentions = draft?.mentions ?? [];
      let restoredRanges = restoreComposerInlineMentionRanges(restoredText, restoredMentions, draft?.inlineMentionRanges);

      if (pending !== undefined) {
        try {
          const catalog = await controllerRef.current.getExtension(
            pending.extensionId,
            pending.runtimeSessionId,
            requestController.signal
          );
          if (cancelled) return;
          const extension = resolvePendingExtensionUse(pending, catalog);
          const applied = extension === undefined
            ? undefined
            : applyPendingExtensionUse(restoredDocument, restoredRanges, pending.commandName);
          if (applied === undefined) {
            hydrationError = translatorRef.current("extensions.useExpired");
          } else {
            restoredDocument = applied.document;
            restoredText = applied.text;
            restoredRanges = applied.inlineMentionRanges;
          }
          await controllerRef.current.clearPendingExtensionUse();
        } catch (error) {
          if (requestController.signal.aborted) return;
          hydrationError = messageOf(error);
        }
      }
      if (cancelled) return;

      restoredExecutionRef.current = restored;
      builtinSkillIntentRef.current = draft?.builtinSkillIntent;
      extensionCommandRef.current = draft?.extensionCommand;
      if (readySuggestion) setRecommendationReturn({ pending: readySuggestion, document: restoredDocument });
      setSelection(restoredSelection);
      editorDocumentRef.current = restoredDocument;
      setEditorDocument(restoredDocument);
      textRef.current = restoredText;
      setText(restoredText);
      updateVoiceDictation(draft?.voiceDictation === true && restoredText.trim() !== "");
      replaceMentions(restoredMentions, restoredRanges);
      setAttachments((current) => {
        revokeAttachments(current);
        return (draft?.attachments ?? []).map(withAttachmentPreview);
      });
      setBrowserComments((current) => {
        revokeBrowserCommentPreviews(current);
        const next = (draft?.browserComments ?? []).map(withBrowserCommentPreview);
        browserCommentsRef.current = next;
        return next;
      });
      setStartKind(draft?.nativeStart.kind ?? "fresh");
      setTeam(draft?.team);
      setTaskModelGroupId(initialModel === undefined ? draft?.taskModelGroupId : undefined);
      setNativeReference(draft?.nativeStart.kind === "attach" ? draft.nativeStart.reference : "");
      setNativeSelectionWarning(undefined);
      const priorOwner = worktreeHydrationOwner.current;
      const sameConnection = priorOwner.profileScope !== profileScope || priorOwner.connection === worktreeConnection;
      worktreeHydrationOwner.current = { profileScope, connection: worktreeConnection };
      const draftTarget = sameConnection && draft?.nativeStart.kind === "fresh" && draft.selection.kind === "target"
        && restoredSelection?.kind === "target" && draft.selection.targetId === restoredSelection.targetId
        ? snapshot.targets.find(target => target.id === restoredSelection.targetId) : undefined;
      setHeldCheckout(draftTarget && draft?.worktree && controllerRef.current.state.connectionState === "offline"
        ? { owner: worktreeOwnerKeyFor(draftTarget), mode: !draft.worktree.enabled ? "main" : draft.worktree.onDemand ? "on-demand" : "immediate" }
        : undefined);
      setWorktreeChoice(draftTarget && draft?.worktree ? {
        owner: worktreeOwnerKeyFor(draftTarget), project: worktreeProjectFor(draftTarget),
        sourceRef: draft.worktree.sourceRef, refreshRemote: draft.worktree.refreshRemote,
        sparseProfile: draft.worktree.sparseProfile
      } : undefined);
      if (draftTarget && draft?.worktree?.linked) setRetainedLinkedCheckout({ owner: worktreeOwnerKeyFor(draftTarget), ...draft.worktree.linked });
      setDraftError(hydrationError);
      setHydratedProfileScope(hydrationOwnerScope);
      if (draftResult.status === "fulfilled" && pendingResult.status === "fulfilled" && !pending
        && !draft?.contactsDialogue && contactsDraft === undefined && recommendationNonce === undefined) {
        setPairedHydration(pairedPin);
      }
      setHydrationRevision((current) => current + 1);
    })().catch((error: unknown) => {
      if (!cancelled) setDraftError(messageOf(error));
    }).finally(() => {
      if (!cancelled) setHydrated(true);
    });
    return () => {
      cancelled = true;
      requestController.abort();
    };
  }, [initialDialogueBackendId, initialTargetId, profileScope, pairedPin, recommendationNonce, recommendationHydrationRetryRevision, contactsDraft, contactsOwnerCurrent, restoredQueueRevision]);

  useEffect(() => {
    if (!hydrated) return;
    const frame = window.requestAnimationFrame(() => setRecommendationRestored(true));
    return () => window.cancelAnimationFrame(frame);
  }, [hydrated, hydrationRevision]);

  useEffect(() => {
    if (!hydrated || projectPickerRequest !== undefined || openPickerRequestId !== undefined) return;
    const frame = window.requestAnimationFrame(() => richEditorRef.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [hydrated, profileScope, projectPickerRequest?.requestId, openPickerRequestId]);

  useEffect(() => {
    if (selection?.kind === "target" || unavailableDialogueBackend !== undefined) return;
    const stillValid = selection === undefined
      ? undefined
      : parseNewSessionSelection(selectionKey, projectTargets, eligibleDialogueBackends);
    if (stillValid !== undefined) return;
    const fallback = defaultNewSessionSelection(activeTargets, eligibleDialogueBackends,
      readAppDefaultModelPreference(controllerRef.current.state.activeProfile?.serverId).current?.backendId ?? suggestedDialogue);
    if (fallback === undefined && selection === undefined) return;
    setSelection(fallback);
    setStartKind("fresh");
    setNativeReference("");
    setNativeSelectionWarning(undefined);
  }, [selectionKey, unavailableDialogueBackend, snapshot.backends, snapshot.settings.backendSettings, snapshot.targets]);

  useLayoutEffect(() => {
    if (selection?.kind !== "target" || !hydrated || hydratedProfileScope !== profileScope || submittingRef.current
      || voice.active || contactsDraft || recommendationNonce || preparationRef.current?.adoptOperationId !== undefined
      || controller.state.connectionState !== "connected" || !retiredNewTaskProject(snapshot, selection.targetId)) return;
    const workspaceBackend = selectedProjectBackend.current?.backendId;
    const preferredBackend = workspaceBackend ?? readAppDefaultModelPreference(controller.state.activeProfile?.serverId).current?.backendId;
    const fallback = eligibleDialogueBackends.find(backend => backend.id === preferredBackend) ?? eligibleDialogueBackends[0];
    if (!fallback) return;
    const document = composerDocumentWithoutLostProjectReferences(editorDocumentRef.current, selection.targetId);
    const retainedMentions = mentionsRef.current.filter(mention => mention.kind !== "workspace" && mention.kind !== "resource");
    const retainedIds = new Set(retainedMentions.map(mention => mention.id));
    replaceMentions(retainedMentions, inlineMentionRangesRef.current.filter(range => retainedIds.has(range.mentionId)));
    editorDocumentRef.current = document;
    setEditorDocument(document);
    setExtraDirectoryIds([]);
    setStartKind("fresh");
    setNativeReference("");
    setNativeSelectionWarning(undefined);
    setSelection({ kind: "dialogue", backendId: fallback.id });
  }, [selection, hydrated, hydratedProfileScope, profileScope, submitting, voice.active, contactsDraft, recommendationNonce,
    preparation?.adoptOperationId, controller.state.connectionState, controller.state.activeProfile?.serverId, snapshot]);

  useEffect(() => {
    if (backend === undefined || selection === undefined) return;
    const restored = restoredExecutionRef.current;
    if (restored !== undefined && restored.selection.kind !== "unselected"
      && newSessionSelectionValue(restored.selection) === selectionKey) {
      restoredExecutionRef.current = undefined;
      const restoredModelKey = restored.providerId.length > 0 && restored.modelId.length > 0
        ? modelKeyFor(restored.providerId, restored.modelId)
        : "";
      const restoredOptions = resolveNewSessionExecutionOptions(backend, snapshot.models, restoredModelKey);
      const restoredModel = snapshot.models.find((model) => model.backendId === backend.id
        && modelKeyFor(model.providerId, model.modelId) === restoredModelKey);
      setModelKey(restoredModelKey);
      const restoredEffort = restoredModel === undefined ? restored.effort ?? "" : restoredOptions.effortSupported && restored.effort !== undefined && restoredModel.efforts.includes(restored.effort)
        ? restored.effort
        : restoredOptions.effortSupported ? defaultModelEffort(restoredModel) ?? "" : "";
      const restoredFast = restoredModel === undefined ? restored.fastMode : resolveModelSpeed(restoredModel, restored.fastMode, restoredOptions.fastModeSupported);
      setEffort(restoredEffort);
      setFastMode(restoredFast);
      const serverIdForDefault = controllerRef.current.state.activeProfile?.serverId;
      const canSeedLocalDefault = isAppDefaultModelBridgeOwner(serverIdForDefault)
        || typeof controllerRef.current.appDefaultModelUi?.getAppDefaultModel !== "function";
      if (canSeedLocalDefault && !readAppDefaultModelPreference(serverIdForDefault).current && restored.providerId && restored.modelId) {
        setAppDefaultModelPreference(serverIdForDefault, { backendId: backend.id, providerId: restored.providerId,
          modelId: restored.modelId, effort: restoredEffort, fastMode: restoredFast });
      }
      setPermissionMode(restoredOptions.permissionModes.includes(restored.permissionMode)
        ? restored.permissionMode
        : restoredOptions.permissionModes[0] ?? "ask");
      setPlanMode(restoredOptions.planModeSupported && restored.planMode);
      const restoredExtraDirectories = selection.kind === "target"
        ? snapshot.extraDirectories.filter(directory => directory.workspaceId === selected?.workspaceId
          && directory.trusted && directoryAccess.includes(directory.access))
        : [];
      setExtraDirectoryIds((restored.extraDirectoryIds ?? []).filter((id) =>
        restoredExtraDirectories.some((directory) => directory.id === id)
      ));
      if (selection.kind === "dialogue") {
        setStartKind("fresh");
        setNativeReference("");
        setNativeSelectionWarning(undefined);
      }
      return;
    }
    const defaults = snapshot.settings.backendSettings.find((settings) => settings.backendId === backend.id);
    const activeServerId = controllerRef.current.state.activeProfile?.serverId;
    const preference = remoteAppDefaultRef.current ?? readAppDefaultModelPreference(activeServerId).current;
    const preferredModel = preference?.backendId === backend.id ? preference : undefined;
    const availableOptions = resolveNewSessionExecutionOptions(backend, snapshot.models, "");
    const modelFor = (route: { readonly providerId: string; readonly modelId: string }) => availableOptions.availableModels.find(
      model => model.providerId === route.providerId && model.modelId === route.modelId);
    const configuredDefault = defaults?.model;
    // A new draft can adopt the current default while the remembered route is unavailable.
    const useConfiguredDefault = contactsDraft === undefined && preferredModel !== undefined && modelFor(preferredModel) === undefined
      && configuredDefault !== undefined && modelSourceAccess(backend, { backendId: backend.id, ...configuredDefault },
        modelFor(configuredDefault), snapshot.providers).available;
    const defaultRoute = useConfiguredDefault ? configuredDefault : preferredModel ?? configuredDefault;
    const defaultModel = defaultRoute === undefined
      ? suggestions.byBackend.get(backend.id)
      : modelFor(defaultRoute);
    const options = resolveNewSessionExecutionOptions(backend, snapshot.models, defaultModel === undefined ? "" : modelKeyFor(defaultModel.providerId, defaultModel.modelId));
    const initialModelChoice = options.modelSwitchSupported ? options.selectedModel : undefined;
    setModelKey(!options.modelSwitchSupported ? "" : defaultRoute !== undefined
      ? modelKeyFor(defaultRoute.providerId, defaultRoute.modelId)
      : initialModelChoice === undefined ? "" : modelKeyFor(initialModelChoice.providerId, initialModelChoice.modelId));
    const initialEffort = initialModelChoice === undefined ? "" : preferredModelEffort(readModelPickerOwnerPreferences(pickerOwnerId), initialModelChoice) ?? "";
    setEffort(options.effortSupported ? defaultRoute?.effort ?? initialEffort : "");
    setFastMode(initialModelChoice === undefined && defaultRoute !== undefined ? defaultRoute.fastMode
      : resolveModelSpeed(initialModelChoice, defaultRoute?.fastMode, options.fastModeSupported));
    const canSeedLocalDefault = isAppDefaultModelBridgeOwner(activeServerId)
      || typeof controllerRef.current.appDefaultModelUi?.getAppDefaultModel !== "function";
    if (canSeedLocalDefault && !preference && initialModelChoice?.available) setAppDefaultModelPreference(activeServerId, {
      backendId: backend.id, providerId: initialModelChoice.providerId, modelId: initialModelChoice.modelId,
      effort: options.effortSupported ? defaultRoute?.effort ?? initialEffort : "", fastMode: resolveModelSpeed(initialModelChoice, defaultRoute?.fastMode, options.fastModeSupported)
    });
    const defaultPermission = defaults?.permissionMode ?? snapshot.settings.policy.defaultMode;
    setPermissionMode(options.permissionModes.includes(defaultPermission) ? defaultPermission : options.permissionModes[0] ?? "ask");
    setPlanMode(options.planModeSupported && (defaults?.planMode ?? false));
    setStartKind("fresh");
    setNativeReference("");
    setNativeSelectionWarning(undefined);
    if (!initialModel || consumedModelRequestRef.current === initialModel.requestId
      || initialModel.backendId !== backend.id || !resolveNewSessionModelRequest(initialModel, controllerRef.current.state)) replaceMentions([], []);
    setExtraDirectoryIds([]);
    inlineMentionActivationRef.current = undefined;
    setInlineMentionActivation(undefined);
    suppressedInlineMentionFromRef.current = undefined;
    commandActivationRef.current = undefined;
    setCommandActivation(undefined);
    suppressedCommandFromRef.current = undefined;
    setPalette(undefined);
    typedPaletteTriggerRef.current = undefined;
  }, [backend?.id, hydrationRevision, selectionKey]);

  useEffect(() => {
    if (!initialModel || consumedModelRequestRef.current === initialModel.requestId || !hydrated
      || hydratedProfileScope !== profileScope || submitting || recommendationNonce !== undefined) return;
    const model = resolveNewSessionModelRequest(initialModel, controllerRef.current.state);
    if (!model) { consumedModelRequestRef.current = initialModel.requestId; return; }
    if (backend?.id !== model.backendId) {
      // Keep the current composer and media in memory. This is a picker intent, not draft hydration.
      setSelection({ kind: "dialogue", backendId: model.backendId });
      return;
    }
    consumedModelRequestRef.current = initialModel.requestId;
    const options = resolveNewSessionExecutionOptions(backend, snapshot.models, modelKeyFor(model.providerId, model.modelId));
    const nextEffort = options.effortSupported ? preferredModelEffort(readModelPickerOwnerPreferences(pickerOwnerId), model) ?? "" : "";
    setModelKey(modelKeyFor(model.providerId, model.modelId));
    setEffort(nextEffort);
    setFastMode(false);
    void writeBackAppDefaultModel(controllerRef.current, pickerOwnerId, { backendId: model.backendId, providerId: model.providerId, modelId: model.modelId,
      effort: nextEffort, fastMode: false }).then((result) => {
      if (result.confirmed && result.current !== undefined) remoteAppDefaultRef.current = result.current;
    });
    setStartKind("fresh");
    setNativeReference("");
    setNativeSelectionWarning(undefined);
  }, [initialModel, hydrated, hydratedProfileScope, profileScope, submitting, recommendationNonce, backend?.id, hydrationRevision, selectionKey]);

  useLayoutEffect(() => {
    if (observedAppDefault.current === appDefaultKey) return;
    observedAppDefault.current = appDefaultKey;
    if (!appDefault || appDefault.backendId !== backend?.id || startKind !== "fresh" || !hydrated || hydratedProfileScope !== profileScope) return;
    const model = execution.availableModels.find(item => item.providerId === appDefault.providerId && item.modelId === appDefault.modelId);
    if (!model?.available) return;
    setModelKey(modelKeyFor(model.providerId, model.modelId));
    setEffort(appDefault.effort);
    setFastMode(appDefault.fastMode);
  }, [appDefaultKey]);

  useEffect(() => {
    if (nativeDiscoveryScope === undefined || selected === undefined) {
      setNativeDiscoveryOwnerScope(undefined);
      setNativeSessions([]);
      setNativeError(undefined);
      setNativeLoading(false);
      setNativeDiscoveryState("idle");
      return;
    }
    const ownerScope = nativeDiscoveryScope;
    const targetId = selected.id;
    const sourceController = controllerRef.current;
    const requestController = new AbortController();
    let current = true;
    setNativeDiscoveryOwnerScope(ownerScope);
    setNativeLoading(true);
    setNativeDiscoveryState("loading");
    setNativeError(undefined);
    setNativeSelectionWarning(undefined);
    setNativeSessions([]);
    void sourceController.discoverNativeSessions(targetId, requestController.signal).then((sessions) => {
      if (!current) return;
      setNativeSessions(sessions);
      setNativeDiscoveryState("ready");
    }).catch((cause: unknown) => {
      if (!current) return;
      setNativeError(cause instanceof Error ? cause.message : translatorRef.current("session.nativeLoadFailed"));
      setNativeDiscoveryState("error");
    }).finally(() => {
      if (current) setNativeLoading(false);
    });
    return () => {
      current = false;
      requestController.abort();
    };
  }, [nativeDiscoveryRevision, nativeDiscoveryScope, selected?.id]);

  useEffect(() => {
    if (!hydrated || startKind !== "attach" || nativeReference.length === 0 || currentNativeDiscoveryState !== "ready") return;
    if (nativeSelectionReady) return;
    setNativeReference("");
    setNativeSelectionWarning(t("session.nativeSelectionUnavailable"));
  }, [currentNativeDiscoveryState, hydrated, nativeReference, nativeSelectionReady, startKind, t]);

  useEffect(() => {
    const sequence = ++worktreeProbeSequenceRef.current;
    if (!hydrated) return;
    const authorityTargetId = worktreeApplicable ? selected!.id : undefined;
    setWorktreeAuthority(authorityTargetId === undefined ? undefined : worktreeOwnerKey);
    if (!worktreeCandidate || worktreeChoice?.project !== worktreeProject) setWorktreeChoice(undefined);
    if (authorityTargetId === undefined || worktreeAuthority !== undefined && worktreeAuthority !== worktreeOwnerKey) {
      setWtExistingWorktree(undefined);
      setWtOneOff(false);
      setWtUseMainOnce(false);
      setWorktreeSummary(undefined);
    }
    if (authorityTargetId === undefined) {
      setWorktreeProbe(undefined);
      setWorktreeSources([]);
      setWorktreeSummary(undefined);
      setWorktreeLoading(false);
      setWorktreeError(undefined);
      return;
    }
    if (controller.state.connectionState === "offline") {
      setWorktreeLoading(false);
      return;
    }
    const abort = new AbortController();
    setWorktreeProbe(undefined);
    setWorktreeSources([]);
    setWorktreeLoading(true);
    setWorktreeError(undefined);
    void controllerRef.current.probeTargetWorktree(authorityTargetId, abort.signal).then(async (probe) => {
      if (abort.signal.aborted || sequence !== worktreeProbeSequenceRef.current) return;
      if (probe.targetId !== authorityTargetId) {
        throw new Error(translatorRef.current("worktree.probeTargetMismatch"));
      }
      setWorktreeProbe(probe);
      if (probe.eligibility !== "eligible") {
        if (worktreeEligibilityConfirmsPlainTask(probe.eligibility)) setWorktreeChoice(current => current?.sparseProfile ? current : undefined);
        setWorktreeSummary(undefined);
        return;
      }
      const [sources, summary] = await Promise.all([
        controllerRef.current.listTargetWorktreeSources(authorityTargetId, abort.signal),
        typeof controllerRef.current.getTargetWorktreeWorkspaceSummary === "function"
          ? controllerRef.current.getTargetWorktreeWorkspaceSummary(authorityTargetId, abort.signal).catch(() => undefined)
          : Promise.resolve(undefined)
      ]);
      if (abort.signal.aborted || sequence !== worktreeProbeSequenceRef.current) return;
      setWorktreeSources(sources);
      setWorktreeSummary(summary);
      if (summary !== undefined) {
        setWtExistingWorktree((current) => current === undefined
          ? undefined
          : summary.linkedWorktrees.find((candidate) => candidate.worktreeKey === current.worktreeKey));
      }
      const key = worktreePreferenceKey(pairedPin, probe.repositoryRoot);
      const preferred = key ? controllerRef.current.state.preferences.worktreeProfilesByProject?.[key] : undefined;
      // Original draft choices survive catalog refreshes, including a removed
      // branch or changed profile. Only a new choice may use a project default.
      setWorktreeChoice(current => {
        const previous = current?.owner === worktreeOwnerKey ? current : undefined;
        const scope = current?.project === worktreeProject ? current.sparseProfile : undefined;
        return { owner: worktreeOwnerKey, project: worktreeProject,
          sourceRef: previous?.sourceRef ?? probe.sourcePreference?.sourceRef
            ?? sources.find(source => source.current)?.ref ?? sources[0]?.ref,
          sparseProfile: resolveSparseProfile(probe.sparseProfiles, scope === undefined ? preferred : scope),
          refreshRemote: probe.canRefreshRemote && previous?.refreshRemote === true };
      });
    }).catch((cause: unknown) => {
      if (abort.signal.aborted || sequence !== worktreeProbeSequenceRef.current) return;
      setWorktreeError(cause instanceof Error ? cause.message : "Could not inspect isolated workspace support.");
    }).finally(() => {
      if (!abort.signal.aborted && sequence === worktreeProbeSequenceRef.current) setWorktreeLoading(false);
    });
    return () => abort.abort();
  }, [controller.state.connectionState, hydrated, hydrationRevision, selected?.id, startKind, worktreeCandidate, worktreeApplicable, worktreeOwnerKey, worktreeProbeRevision]);

  useEffect(() => {
    if (selectedModel === undefined) return;
    if (!selectedModel.efforts.includes(effort)) setEffort(defaultModelEffort(selectedModel) ?? "");
    if (resolveModelSpeed(selectedModel, fastMode) !== fastMode) setFastMode(false);
  }, [modelKey, selectedModel?.modelId, selectedModel?.providerId, selectedModel?.supportsFast, selectedModel?.supportsUltrafast, fastMode]);

  const boundCommand = extensionCommandInDraft(text, extensionCommandRef.current);
  useLayoutEffect(() => {
    if (!extensionCommandInDraft(text, extensionCommandRef.current)) extensionCommandRef.current = undefined;
  }, [text]);
  const pairedEligible = !team && !boundCommand && !!pairedPin && pairedHydration === pairedPin && hydrated && hydratedProfileScope === profileScope
    && !controller.state.sessionAccess && !controller.state.partnerWindowOwner && controller.state.taskSource?.kind !== "joined"
    && !contactsDraft && !recommendationNonce && !regionCaptureAttachment && !recommendationBusy && startKind === "fresh"
    && !personalDevelopmentLaunch && !objectiveDialog && !composerBuiltInCommand(text, commandOptions)
    && !submitting && !voice.active && !pastedTextTarget && (selection?.kind !== "target" || selected?.trusted === true && !selected.archived);
  useEffect(() => {
    if (!hydrated || hydratedProfileScope !== profileScope || submitting) return;
    if (queuedEmptyDocumentRef.current === editorDocument && attachments.length === 0 && browserComments.length === 0) return;
    const linkedCheckout = wtExistingWorktree ?? linkedCheckoutToRestore;
    const draft: NewSessionLocalDraft = {
      ...(team && { team }),
      ...(boundCommand && { extensionCommand: boundCommand }),
      ...(taskModelGroupId === undefined || !taskModelGroupsAllowed ? {} : { taskModelGroupId }),
      ...(contactsDialogueRef.current === undefined ? {} : { contactsDialogue: contactsDialogueRef.current }),
      ...(preparationRef.current === undefined ? {} : { preparation: preparationRef.current }),
      selection: selection ?? { kind: "unselected" },
      nativeStart: startKind === "attach" && selected !== undefined && nativeReference.length > 0
        ? { kind: "attach", reference: nativeReference }
        : { kind: "fresh" },
      providerId: modelSelection?.providerId ?? "",
      builtinSkillIntent: builtinSkillIntentForText(text, builtinSkillIntentRef.current),
      modelId: modelSelection?.modelId ?? "",
      ...((selectedModel === undefined ? effort.length > 0 : execution.effortSupported && selectedModel.efforts.includes(effort)) ? { effort } : {}),
      fastMode: selectedModel === undefined ? fastMode : resolveModelSpeed(selectedModel, fastMode, execution.fastModeSupported),
      permissionMode: execution.permissionModes.includes(permissionMode) ? permissionMode : execution.permissionModes[0] ?? "ask",
      planMode: execution.planModeSupported && planMode,
      worktree: {
        enabled: worktreeEnabled,
        ...(onDemand && !linkedCheckout && { onDemand: true as const }),
        ...(sparseProfile === undefined ? {} : { sparseProfile }),
        ...(worktreeSourceRef === undefined ? {} : { sourceRef: worktreeSourceRef }),
        refreshRemote: refreshWorktreeRemote,
        ...(linkedCheckout ? { linked: { worktreeKey: linkedCheckout.worktreeKey, branch: linkedCheckout.branch } } : {})
      },
      text,
      ...(voiceDictation && text.trim() !== "" ? { voiceDictation: true } : {}),
      editorDocument,
      mentions: composerMentionsFromRanges(mentions, inlineMentionRanges),
      inlineMentionRanges,
      attachments,
      browserComments,
      ...(canSelectExtraDirectories ? { extraDirectoryIds } : {})
    };
    const sourceControllerRef = { current: controllerRef.current };
    const paired = pairedEligible && pairedPin && controller.state.activeProfile && controller.openNewComposerDraft && backend && selection
      ? { owner: pairedPin, profileId: controller.state.activeProfile.id, backendId: backend.id, backendGeneration: backend.instanceGeneration,
        ...(selected ? { target: { id: selected.id, revision: selected.revision, workspaceId: selected.workspaceId } } : {}) }
      : undefined;
    latestDraftRef.current = { controller: sourceControllerRef.current, draft, paired };
    let cancelled = false;
    const timer = window.setTimeout(() => {
      if (latestDraftRef.current?.draft !== draft || submittingRef.current) return;
      void enqueueNewSessionDraftSave(draftSaveChainRef, sourceControllerRef, draft, paired).then(() => {
        // The outbox compares against the last committed version, even if the editor changed while saving it.
        if (mountedRef.current && preparationOwnerRef.current === preparationOwner) lastSavedDraftRef.current = draft;
        if (!cancelled) setDraftError(undefined);
      }).catch((error: unknown) => { if (!cancelled) setDraftError(messageOf(error)); });
    }, 420);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [controller.saveNewSessionDraft, controller.openNewComposerDraft, pairedEligible, pairedPin, preparationOwner, backend?.id, backend?.instanceGeneration, selected?.revision, selected?.workspaceId, team,
    attachments, browserComments, canSelectExtraDirectories, editorDocument, effort, execution.effortSupported, execution.fastModeSupported, execution.permissionModes, execution.planModeSupported, extraDirectoryIds, fastMode, hydrated, hydratedProfileScope, linkedCheckoutToRestore, mentions, inlineMentionRanges, modelKey, nativeReference, permissionMode, planMode, preparation, profileScope, refreshWorktreeRemote, selected?.id, selectedModel?.efforts, selectedModel?.supportsFast, selectionKey, startKind, submitting, taskModelGroupId, taskModelGroupsAllowed, text, voiceDictation, worktreeEnabled, onDemand, worktreeSourceRef, sparseProfile, wtExistingWorktree?.worktreeKey, wtExistingWorktree?.branch]);

  const draftMedia = [...attachments, ...browserComments.map((item) => item.screenshot)];
  const attachmentsAllowed = draftAttachmentsAllowed(draftMedia, attachmentPolicy);
  const mentionsAllowed = composerDirectoryReferencesAllowed(editorDocument, mentionPolicy.directories, usableWorkspace?.id) && newTaskMentionsAllowed(
    composerMentionsFromRanges(mentions, inlineMentionRanges),
    mentionPolicy,
    usableWorkspace?.id
  );
  const hasInput = !composerDocumentIsEmpty(editorDocument) || attachments.length > 0 || browserComments.length > 0;
  const followProjectSource = useRef(false);
  followProjectSource.current = !hasInput && !preparation && !submitting && !worktreePreferenceSaving
    && !wtExistingWorktree && !linkedCheckoutToRestore;
  const sourcePreference = currentWorktreeProbe?.sourcePreference;
  const displayedCheckout = useRef({ mode: checkoutMode, sequence: computerDefault?.sequence });
  displayedCheckout.current = { mode: checkoutMode, sequence: computerDefault?.sequence };
  useEffect(() => {
    if (!selected || !sourcePreference || !worktreeCatalogReady) return;
    const controller = new AbortController();
    const targetId = selected.id;
    void (async () => {
      for await (const update of controllerRef.current.watchTargetWorktreePreferences(targetId, sourcePreference, computerDefault, controller.signal)) {
        if (controller.signal.aborted) return;
        const next = update.checkoutDefault;
        if (next) {
          // A notification can follow the response to our own choice. Only
          // an actual change from another window can pin an edited form.
          const displayed = displayedCheckout.current;
          if (!defaultWrite.current && !followProjectSource.current && displayed.sequence !== undefined && next.sequence > displayed.sequence) {
            setHeldCheckout({ owner: worktreeOwnerKey, mode: displayed.mode });
          }
          setWorktreeProbe(current => current?.targetId === targetId && current.checkoutDefault?.projectBinding === next.projectBinding
            && current.checkoutDefault.sequence < next.sequence ? { ...current, checkoutDefault: next } : current);
        }
        const saved = update.sourcePreference;
        if (!saved) continue;
        setWorktreeProbe(current => current?.targetId === targetId && current.sourcePreference?.projectBinding === saved.projectBinding
          && current.sourcePreference.sequence < saved.sequence ? { ...current, sourcePreference: saved } : current);
        if (!sourceWrite.current && followProjectSource.current) {
          const ref = saved.sourceRef ?? suggestedWorktreeSource?.ref;
          setWorktreeChoice(current => current?.owner === worktreeOwnerKey ? { ...current, sourceRef: ref } : current);
        }
      }
    })().catch(() => {
      if (!controller.signal.aborted) setWorktreeError(translatorRef.current("worktreeBar.sourceUpdatesStopped"));
    });
    return () => controller.abort();
  }, [worktreeOwnerKey, worktreeCatalogReady, sourcePreference?.projectBinding, selected?.id, suggestedWorktreeSource?.ref]);
  const validContext = selection?.kind === "dialogue"
    ? backend !== undefined && unavailableDialogueBackend === undefined
    : selection?.kind === "target" && selected !== undefined && backend !== undefined && targetWorkspaceReady
      && (startKind === "fresh" || nativeSelectionReady);
  const canQueueCreation = !team && (offlineTargetReady || offlineDialogueReady) && startKind === "fresh" && contactsDraft === undefined && recommendationNonce === undefined
    && preparation?.adoptOperationId === undefined && !linkedCheckoutToRestore && !onDemandUnavailable && !worktreePreferenceSaving && !worktreeSourceMissing && !worktreeProfileMissing
    && !builtinSkillIntentForText(text, builtinSkillIntentRef.current) && !boundCommand
    && !composerBuiltInCommand(text, { learnSupported: true, goalSupported: true, personalDevelopmentSupported: true });
  const modelRouteReady = groupPreview?.selected !== undefined || modelSourceAccess(backend, modelSelection, selectedModel, snapshot.providers).available;
  const worktreeDecisionReady = !linkedCheckoutToRestore && !onDemandUnavailable && !worktreeProfileMissing && (!worktreePreferenceRelevant || (
    ownsWorktreeState && !worktreePreferenceSaving && (!worktreeLoading || projectWorktreeMode !== undefined)
    && (!worktreeIsolationRequested || (worktreeCatalogReady && !worktreeSourceMissing))
    && (worktreeMode !== "existing" || (!worktreeLoading && worktreeError === undefined))
  ));
  const contactsReady = contactsDraft === undefined || (contactsOwnerCurrent && contactsDialogueRef.current !== undefined
    && contactsTrust !== undefined && contactsTrust.connectionGeneration === controller.state.connectionGeneration
    && contactsTrust.backendId === backend?.id);
  const groupCatalogReady = !taskModelGroupsAllowed || !taskModelGroupId || groupRevision !== undefined;
  const teamAvailable = startKind === "fresh" && contactsDraft === undefined && !recommendationNonce && !regionCaptureAttachment
    && !controller.state.partnerWindowOwner && !controller.state.sessionAccess && controller.state.taskSource?.kind !== "joined" && controller.taskTeams;
  const teamTarget = teamAvailable && selected && teamLead(snapshot, selected.id);
  const teamDialogue = teamAvailable && selection?.kind === "dialogue" && backend && !unavailableDialogueBackend
    && backend.instanceGeneration !== undefined && controller.prepareTeamDialogue && backend.id;
  const canCreateTask = contactsReady && hydrated && controller.state.connectionState === "connected" && validContext && modelRouteReady && groupCatalogReady && worktreeDecisionReady && fullAccessConfirmation === undefined && !submitting;
  const canFinishVoiceSend = (canCreateTask || canQueueCreation && hydrated && modelRouteReady && groupCatalogReady && !submitting
    && fullAccessConfirmation === undefined) && !externalHistorySelected && attachmentsAllowed && mentionsAllowed;
  const personalDraft = contactsDraft === undefined && composerBuiltInCommand(text, commandOptions)?.kind === "personalDevelopment";
  const canSend = !externalHistorySelected && (canFinishVoiceSend || personalDraft && personalDevelopmentSupported && hydrated && !submitting)
    && hasInput && !voice.active;
  const projectConversionApi = window.jokoDesktop?.previewProjectConfiguration;
  const projectConversionProfile = controller.state.activeProfile?.id;
  const projectConversion = projectConversionApi && projectConversionProfile && contactsDraft === undefined && selected?.trusted === true && startKind === "fresh"
    ? localProjectConversion(usableWorkspace, backend?.id, controller.state.activeProfile?.managedLocal === true,
      backend?.capabilities.get("workspace.files.write")?.supported === true) : undefined;
  const conversionScope = projectConversion === undefined ? "" : JSON.stringify([
    profileScope, controller.state.connectionGeneration, projectConversion.workspaceId, usableWorkspace?.revision, projectConversion.backend
  ]);
  const configurationPlanner: ProjectConversionPlanner | undefined = projectConversionApi && projectConversionProfile
    ? (backend, files, scripts) => projectConversionApi(projectConversionProfile, backend, files, scripts) : undefined;
  const worktreeModelNaming = controller.state.preferences.worktreeModelNaming === true;
  const prewarmWorktree = effectiveWorktreeEnabled
    ? {
        ...(worktreeSourceRef === undefined ? {} : { sourceRef: worktreeSourceRef }),
        ...(sparseProfile && { sparseProfile }),
        ...(onDemand && { onDemand: true as const }),
        refreshRemote: refreshWorktreeRemote && currentWorktreeProbe?.canRefreshRemote === true
      }
    : undefined;
  const prewarmDraft: NewSessionDraft | undefined = contactsDraft === undefined && selection?.kind === "target" && selected?.trusted === true
    && selectedGroupId === undefined
    && selected.remoteWorkspace === undefined && targetWorkspaceReady && startKind === "fresh"
    && backend?.capabilities.get("session.prewarm")?.supported === true && modelRouteReady && selectedModel !== undefined
    && worktreeDecisionReady && worktreeMode !== "existing" && !(prewarmWorktree && worktreeModelNaming)
    && extraDirectoryIds.length === 0 && !personalDraft
    ? { targetId: selected.id, expectedTargetRevision: selected.revision, name: t("session.newName"), nativeStart: { kind: "fresh" },
      providerId: selectedModel.providerId, modelId: selectedModel.modelId,
      ...(execution.effortSelectable && effort.length > 0 ? { effort } : {}),
      fastMode: resolveModelSpeed(selectedModel, fastMode, execution.fastModeSelectable),
      permissionMode: execution.permissionModes.includes(permissionMode) ? permissionMode : execution.permissionModes[0] ?? "ask",
      planMode: execution.planModeSupported && planMode,
      ...(prewarmWorktree === undefined ? {} : { worktree: prewarmWorktree }) } : undefined;
  const prewarmConfiguration = prewarmDraft === undefined ? "" : JSON.stringify(prewarmDraft, (_key, value: unknown) => typeof value === "bigint" ? value.toString() : value);
  const prewarmVoiceGraceRef = useRef(0);
  useEffect(() => {
    const profileId = controller.state.activeProfile?.id;
    if (profileId && preparation?.sessionId) previewProvisionalTask(profileId, preparation.sessionId, preparation.draftId,
      text || attachments[0]?.file.name || (voice.active ? t("session.unsent") : ""));
  }, [controller.state.activeProfile?.id, preparation, text, attachments, voice.active, t]);
  if (voice.active) prewarmVoiceGraceRef.current = Date.now() + 60_000;
  useEffect(() => {
    if (!hydrated || hydratedProfileScope !== profileScope || submitting || controller.state.connectionState !== "connected"
      || !controller.readSessionPreparation || !controller.discardProvisionalSession || !controller.prewarmSession) return;
    if (hasInput && !prewarmInputIntent && !voice.active) return;
    let retired = false;
    const run = async (): Promise<void> => {
      if (retired || submittingRef.current) return;
      try {
        if ((hasInput || voice.active) && prewarmDraft) {
          if (projectConversion && configurationPlanner) {
            if (prewarmConversion.current?.scope !== conversionScope) {
              const preview = await inspectProjectConfiguration(controller, projectConversion, configurationPlanner, () => !retired).catch(() => undefined);
            if (retired || submittingRef.current) return;
              prewarmConversion.current = { scope: conversionScope, available: (preview?.candidates.length ?? 0) > 0 };
            }
            if (prewarmConversion.current?.available === true) return;
          }
          await provisionalTask.prepare(prewarmDraft);
        }
        else if (!voice.active && Date.now() >= prewarmVoiceGraceRef.current) await provisionalTask.retire();
      } catch (error) { if (!retired && preparationRef.current) setDraftError(messageOf(error)); }
    };
    const delay = hasInput || voice.active ? 350 : Math.max(1_000, prewarmVoiceGraceRef.current - Date.now());
    const timer = window.setTimeout(() => { void run(); }, delay);
    const reconcile = !hasInput && !voice.active && preparation !== undefined
      ? window.setInterval(() => { void run(); }, 5_000) : undefined;
    return () => { retired = true; window.clearTimeout(timer); if (reconcile !== undefined) window.clearInterval(reconcile); };
  }, [hydrated, hydratedProfileScope, profileScope, submitting, controller.state.connectionState, hasInput, text, voice.active, prewarmConfiguration, provisionalTask, preparation, prewarmInputIntent, conversionScope]);
  const submissionScope = useMemo(() => ({}), [
    team,
    profileScope,
    controller.state.connectionGeneration,
    contactsReady,
    selectionKey,
    selected?.revision,
    backend?.id,
    backend?.instanceGeneration,
    backend?.health,
    backend?.capabilities.get("input.text")?.supported,
    usableWorkspace?.id,
    startKind,
    nativeReference,
    modelKey,
    selectedModel?.providerId,
    selectedModel?.modelId,
    effort,
    fastMode,
    permissionMode,
    planMode,
    effectiveWorktreeEnabled,
    worktreeModelNaming,
    onDemand,
    worktreeMode,
    wtExistingWorktree?.worktreeKey,
    worktreeSourceRef,
    sparseProfile,
    refreshWorktreeRemote,
    controller.getArtifactUrl,
    voiceRoot
  ]);
  const submissionEpochRef = useRef<object | undefined>(undefined);
  const submissionScopeRef = useRef(submissionScope); submissionScopeRef.current = submissionScope;
  const submissionValidityRef = useRef(false);
  submissionValidityRef.current = contactsReady && hydrated && validContext && modelRouteReady && (externalHistorySelected || attachmentsAllowed && mentionsAllowed) && worktreeDecisionReady && fullAccessConfirmationRef.current === undefined && controller.state.connectionState === "connected";
  const captureValidity = useRef(submissionValidityRef.current);
  captureValidity.current = contactsReady && hydrated && validContext && modelRouteReady && worktreeDecisionReady
    && fullAccessConfirmationRef.current === undefined && controller.state.connectionState === "connected" && attachmentPolicy.images;
  useLayoutEffect(() => {
    const ownerWindow = voiceRoot?.ownerDocument.defaultView;
    const activate = (): void => { submissionEpochRef.current = {}; };
    const retire = (): void => { submissionEpochRef.current = undefined; submissionRef.current = undefined; submissionAbortRef.current?.abort(); submissionAbortRef.current = undefined; submissionOriginRef.current = undefined; setObjectiveDialog(undefined); setPersonalDevelopmentLaunch(undefined); setSubmitting(false); };
    activate();
    ownerWindow?.addEventListener("pagehide", retire); ownerWindow?.addEventListener("pageshow", activate);
    return () => { retire(); ownerWindow?.removeEventListener("pagehide", retire); ownerWindow?.removeEventListener("pageshow", activate); };
  }, [submissionScope, voiceRoot]);
  const pairedSkillIntent = builtinSkillIntentForText(text, builtinSkillIntentRef.current);
  const pairedInput = useMemo<ComposerDraft>(() => ({
    text, editorDocument, attachments, browserComments, mentions, inlineMentionRanges, deliveryMode: "prompt",
    ...(voiceDictation && text.trim() !== "" ? { voiceDictation: true } : {}),
    builtinSkillIntent: pairedSkillIntent
  }), [text, voiceDictation, editorDocument, attachments, browserComments, mentions, inlineMentionRanges, pairedSkillIntent]);
  const [pairedNotice, setPairedNotice] = useState<DraftNotice>();
  const pairedLabels = draftLabels(controller.state.effectiveLocale);
  const pairedReady = pairedEligible && controller.state.connectionState === "connected";
  useLayoutEffect(() => {
    setPairedNotice(undefined);
    const open = controller.openNewComposerDraft;
    const epoch = submissionEpochRef.current;
    if (!pairedReady || !open || !epoch) return;
    const current = () => mountedRef.current && pageRef.current?.isConnected === true
      && submissionEpochRef.current === epoch && !submittingRef.current && !submissionRef.current
      && !commandComposingRef.current && !voice.isActive() && controllerRef.current.openNewComposerDraft === open
      && editorDocumentRef.current === editorDocument && attachmentsRef.current === attachments
      && mentionsRef.current === mentions && inlineMentionRangesRef.current === inlineMentionRanges
      && browserCommentsRef.current === browserComments;
    return followPairedDraft({
      current, open, digest: sha256HexSync, notify: setPairedNotice,
      encode: signal => encodeNewComposerDraft(pairedInput, signal),
      install: async (body, signal) => {
        const next = decodeWebDraft(body, "prompt", attachmentPolicy);
        checkPairedDraftRoundTrip(body, await encodeNewComposerDraft(next, signal));
        signal.throwIfAborted();
        const latest = latestDraftRef.current;
        if (!current() || !latest || latest.draft.editorDocument !== editorDocument) return false;
        const document = next.editorDocument!, files = next.attachments.map(withAttachmentPreview);
        const merged = { ...latest.draft, editorDocument: document, text: next.text, attachments: files,
          mentions: next.mentions, inlineMentionRanges: next.inlineMentionRanges ?? [],
          ...(next.voiceDictation === true && next.text.trim() !== "" ? { voiceDictation: true } : { voiceDictation: undefined }) };
        latestDraftRef.current = { controller: latest.controller, draft: merged };
        revokeAttachments(attachmentsRef.current);
        editorDocumentRef.current = document;
        textRef.current = next.text;
        attachmentsRef.current = files;
        setPrewarmInputIntent(false);
        setEditorDocument(document);
        setText(next.text);
        updateVoiceDictation(next.voiceDictation === true && next.text.trim() !== "");
        setAttachments(files);
        replaceMentions(next.mentions, next.inlineMentionRanges ?? []);
        await enqueueNewSessionDraftSave(draftSaveChainRef, { current: latest.controller }, merged);
        return true;
      }
    });
  }, [pairedReady, pairedInput, attachmentPolicy, controller.openNewComposerDraft, submissionScope]);

  useLayoutEffect(() => () => attachmentPicker.retire(), [attachmentPicker, submissionScope]);
  useLayoutEffect(() => {
    if (submissionOriginRef.current !== undefined && !submissionOriginRef.current.isCurrent()) submissionAbortRef.current?.abort();
  });
  const submitRef = useRef<(
    document?: JSONContent,
    options?: NewTaskSubmitOptions
  ) => Promise<void>>(async () => undefined);
  const voiceSendFlight = useRef<object | undefined>(undefined);
  const finishVoiceAndSend = (): void => {
    if (!canFinishVoiceSend || voiceSendFlight.current !== undefined) return;
    const flight = {}; voiceSendFlight.current = flight;
    const scope = submissionScope; const epoch = submissionEpochRef.current;
    void voice.finish().then(async (result) => {
      if (voiceSendFlight.current !== flight || result.kind !== "applied" || !result.isCurrent() || submissionScopeRef.current !== scope || submissionEpochRef.current !== epoch || !submissionValidityRef.current) return;
      await submitRef.current(result.value.document);
    }).finally(() => { if (voiceSendFlight.current === flight) voiceSendFlight.current = undefined; });
  };
  useLayoutEffect(() => () => { voiceSendFlight.current = undefined; }, [submissionScope]);
  useGamepadVoiceInput(voiceRoot, voice.scope, {
    enabled: voice.supported && hydrated && !submitting,
    isActive: voice.isActive, getCaptureIdentity: voice.getCaptureIdentity,
    start: voice.start, finish: voice.finish, cancel: voice.cancel
  });
  const enterBehavior = (doc: JSONContent) => ({
    turnRunning: false, platform: currentComposerPlatform(),
    multiline: controller.state.preferences.composerSendShortcut === "smart" && multilineComposerDocument(doc,
      voice.active ? voice.update?.session?.result?.text ?? voice.update?.session?.draft?.text : "")
  });
  const heldVoice = useHeldVoiceInput({
    scope: voice.scope, root: voiceRoot, sendTarget: voiceSendTarget, canSend: canFinishVoiceSend,
    enabled: voice.supported && hydrated && !submitting, phase: voice.phase,
    shortcut: voice.preferences.shortcut, nativeShortcut: window.jokoDesktop?.capabilities.includes("voice.globalDictation") === true,
    isActive: voice.isActive, start: voice.start, finish: voice.finish, cancel: voice.cancel, onSend: finishVoiceAndSend,
    isSendKey: (event) => {
      if (palette !== undefined) return false;
      const intent = resolveComposerEnterIntent(event, controller.state.preferences.composerSendShortcut, enterBehavior(editorDocumentRef.current));
      return intent === "queue" || intent === "steer";
    }
  });

  const closePalette = (restoreFocus = false): void => {
    typedPaletteTriggerRef.current = undefined;
    replaceInlineMentionActivation(undefined);
    replaceCommandActivation(undefined);
    setPalette(undefined);
    if (restoreFocus) requestAnimationFrame(() => richEditorRef.current?.focus());
  };

  const closeInlineMention = (restoreFocus = false, suppress = false): void => {
    const active = inlineMentionActivationRef.current;
    if (suppress && active?.source === "typed") suppressedInlineMentionFromRef.current = active.from;
    closePalette(restoreFocus);
  };

  useEffect(() => {
    if (!canMention && palette === "mention") {
      typedPaletteTriggerRef.current = undefined;
      replaceInlineMentionActivation(undefined);
      setPalette(undefined);
      return;
    }
    if (!mentionPolicy.directories && inlineMentionActivationRef.current !== undefined) {
      typedPaletteTriggerRef.current = undefined;
      replaceInlineMentionActivation(undefined);
      if (palette === "mention") setPalette(undefined);
    }
  }, [canMention, mentionPolicy.directories, palette]);

  const updateDocument = (nextDocument: JSONContent, isComposing = false, mapRanges?: (ranges: readonly ComposerInlineMentionRange[]) => readonly ComposerInlineMentionRange[]): void => {
    // Pasting and direct text insertion can change the editor without a keydown.
    setSuggestionPreview(undefined);
    setPrewarmInputIntent(true);
    const normalizedDocument = normalizeComposerDocument(nextDocument);
    const nextText = composerDocumentPlainText(normalizedDocument);
    // An update without its originating transaction has no occurrence authority.
    const nextRanges = mapRanges?.(inlineMentionRangesRef.current) ?? [];
    replaceMentions(composerMentionsFromRanges(mentionsRef.current, nextRanges), nextRanges);
    voiceDictionaryLearning.observe(nextText, isComposing);
    editorDocumentRef.current = normalizedDocument;
    setEditorDocument(normalizedDocument);
    textRef.current = nextText;
    setText(nextText);
    commandComposingRef.current = isComposing;
    const editor = composerRootRef.current?.querySelector<HTMLElement>(".composer-rich-editor__content") ?? null;
    const caret = composerCaretTextOffset(editor, editor?.ownerDocument.getSelection() ?? null) ?? nextText.length;
    const command = commandItems.length === 0
      ? undefined
      : detectComposerCommandActivation(nextText, caret, { isComposing, bashMode: false });
    if (command !== undefined) {
      typedPaletteTriggerRef.current = undefined;
      replaceInlineMentionActivation(undefined);
      suppressedInlineMentionFromRef.current = undefined;
      if (suppressedCommandFromRef.current === command.from) {
        replaceCommandActivation(undefined);
        if (palette === "commands") setPalette(undefined);
        return;
      }
      replaceCommandActivation(command);
      setCommandActiveIndex(0);
      setPalette("commands");
      return;
    }
    suppressedCommandFromRef.current = undefined;
    replaceCommandActivation(undefined);
    const mentionTrigger = mentionPolicy.directories && !isComposing
      ? detectComposerInlineMention(nextText, caret, nextRanges)
      : null;
    if (mentionTrigger !== null) {
      typedPaletteTriggerRef.current = "@";
      if (suppressedInlineMentionFromRef.current === mentionTrigger.from) {
        replaceInlineMentionActivation(undefined);
        if (palette === "mention") setPalette(undefined);
        return;
      }
      replaceInlineMentionActivation({ ...mentionTrigger, source: "typed" });
      setInlineMentionActiveIndex(0);
      setPalette("mention");
      return;
    }
    suppressedInlineMentionFromRef.current = undefined;
    replaceInlineMentionActivation(undefined);
    const typedPalette = resolveTypedComposerPalette(nextText, isComposing, false);
    if (typedPalette === "mention" && !canMention) {
      closePalette();
      return;
    }
    if (typedPalette === "mention") {
      typedPaletteTriggerRef.current = "@";
      setPalette("mention");
      return;
    }
    closePalette();
  };

  useEffect(() => {
    const editor = composerRootRef.current?.querySelector<HTMLElement>(".composer-rich-editor__content") ?? null;
    const ownerDocument = editor?.ownerDocument;
    const ownerWindow = ownerDocument?.defaultView;
    if (editor === null || ownerDocument === undefined || ownerWindow === null || ownerWindow === undefined) return;
    const trackSelection = (): void => {
      const caret = composerCaretTextOffset(editor, ownerWindow.getSelection());
      if (caret === undefined || submitting) return;
      if (mentionPolicy.directories) {
        const activeMention = inlineMentionActivationRef.current;
        if (activeMention?.source === "button") return;
        const detectedMention = commandComposingRef.current
          ? null
          : detectComposerInlineMention(textRef.current, caret, inlineMentionRangesRef.current);
        if (detectedMention !== null) {
          replaceCommandActivation(undefined);
          suppressedCommandFromRef.current = undefined;
          if (suppressedInlineMentionFromRef.current === detectedMention.from) return;
          if (activeMention?.from === detectedMention.from
            && activeMention.to === detectedMention.to
            && activeMention.query === detectedMention.query
            && activeMention.quoted === detectedMention.quoted) return;
          typedPaletteTriggerRef.current = "@";
          replaceInlineMentionActivation({ ...detectedMention, source: "typed" });
          setInlineMentionActiveIndex(0);
          setPalette("mention");
          return;
        }
        suppressedInlineMentionFromRef.current = undefined;
        if (activeMention?.source === "typed") {
          replaceInlineMentionActivation(undefined);
          if (palette === "mention") setPalette(undefined);
        }
      }
      const command = commandItems.length === 0
        ? undefined
        : detectComposerCommandActivation(textRef.current, caret, {
            isComposing: commandComposingRef.current,
            bashMode: false
          });
      if (command === undefined) {
        suppressedCommandFromRef.current = undefined;
        if (commandActivationRef.current !== undefined) {
          replaceCommandActivation(undefined);
          if (palette === "commands") setPalette(undefined);
        }
        return;
      }
      if (suppressedCommandFromRef.current === command.from) return;
      const previous = commandActivationRef.current;
      if (previous?.from === command.from && previous.to === command.to && previous.query === command.query) return;
      typedPaletteTriggerRef.current = undefined;
      replaceCommandActivation(command);
      setCommandActiveIndex(0);
      setPalette("commands");
    };
    ownerDocument.addEventListener("selectionchange", trackSelection);
    return () => ownerDocument.removeEventListener("selectionchange", trackSelection);
  }, [commandItems.length, mentionPolicy.directories, palette, submitting]);

  const focusComposerAt = (offset: number): void => {
    requestAnimationFrame(() => {
      richEditorRef.current?.focus();
      const editor = composerRootRef.current?.querySelector<HTMLElement>(".composer-rich-editor__content") ?? null;
      setComposerCaretTextOffset(editor, editor?.ownerDocument.getSelection() ?? null, offset);
    });
  };

  const openInlineMentionPalette = (): void => {
    if (submitting || !mentionPolicy.directories) return;
    const editor = composerRootRef.current?.querySelector<HTMLElement>(".composer-rich-editor__content") ?? null;
    const selectedOffset = composerCaretTextOffset(editor, editor?.ownerDocument.getSelection() ?? null);
    const from = Math.min(Math.max(selectedOffset ?? textRef.current.length, 0), textRef.current.length);
    typedPaletteTriggerRef.current = undefined;
    suppressedInlineMentionFromRef.current = undefined;
    suppressedCommandFromRef.current = undefined;
    replaceCommandActivation(undefined);
    replaceInlineMentionActivation({ from, to: from, query: "", quoted: false, source: "button" });
    setInlineMentionActiveIndex(0);
    setPalette("mention");
  };

  const selectInlineMention = (item: ComposerMentionCatalogItem, reference = false): void => {
    if (submitting || !mentionPolicy.directories) return;
    const activation = inlineMentionActivationRef.current;
    const selectedItem = inlineMentionCatalogItems.find((candidate) => candidate.id === item.id);
    if (activation === undefined || selectedItem === undefined || selectedItem.disabled === true) return;
    const directoryToken = selectedItem.kind === "directory" && !reference
      ? composerDirectoryQueryToken(selectedItem.path, workspacePathStyle === "posix")
      : undefined;
    const mention = selectedItem.mention;
    if (directoryToken === undefined) {
      if (mention === undefined || !newTaskMentionsAllowed([mention], mentionPolicy, usableWorkspace?.id)) return;
      if (mention.kind === "workspace"
        && (mention.workspaceId !== usableWorkspace?.id || (selectedItem.kind === "directory") !== (mention.directory === true))) return;
    }
    const trailingChar = textRef.current[activation.to];
    const needsSeparator = composerMentionNeedsTrailingSeparator(trailingChar);
    const hasLeadingWhitespace = trailingChar !== undefined && /\s/u.test(trailingChar);
    const replacement = directoryToken ?? `${mention!.token}${needsSeparator ? " " : ""}`;
    const nextDocument = replaceComposerDocumentTextRange(
      editorDocumentRef.current,
      activation.from,
      activation.to,
      replacement
    );
    if (nextDocument === undefined) return;
    voiceDictionaryLearning.clear();
    const nextText = composerDocumentPlainText(nextDocument);
    const mappedRanges = remapComposerInlineMentionReplacement(
      inlineMentionRangesRef.current,
      activation.from,
      activation.to,
      replacement.length
    );
    editorDocumentRef.current = nextDocument;
    setEditorDocument(nextDocument);
    textRef.current = nextText;
    setText(nextText);
    if (directoryToken !== undefined) {
      replaceMentions(composerMentionsFromRanges(mentionsRef.current, mappedRanges), mappedRanges);
      const caret = activation.from + directoryToken.length;
      const detected = detectComposerInlineMention(nextText, caret, mappedRanges);
      if (detected === null) {
        closePalette();
      } else {
        replaceInlineMentionActivation({ ...detected, source: activation.source });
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
    }].sort((left, right) => left.from - right.from || left.to - right.to);
    replaceMentions([
      ...composerMentionsFromRanges(mentionsRef.current, mappedRanges).filter((candidate) => candidate.id !== mention!.id),
      mention!
    ], nextRanges);
    const caret = activation.from + mention!.token.length + (needsSeparator || hasLeadingWhitespace ? 1 : 0);
    closePalette();
    focusComposerAt(Math.min(caret, nextText.length));
  };

  const insertPaletteItem = (item: ComposerPaletteItem): void => {
    if (submitting || item.mention !== undefined && !newTaskMentionsAllowed([item.mention], mentionPolicy, usableWorkspace?.id)) return;
    voiceDictionaryLearning.clear();
    const activeCommand = commandActivationRef.current;
    if (palette === "commands" && activeCommand !== undefined) {
      const next = replaceNewSessionCommandDocument(editorDocumentRef.current, activeCommand, item);
      if (next === undefined) return;
      const replacementLength = next.caret - activeCommand.from;
      const nextRanges = remapComposerInlineMentionReplacement(
        inlineMentionRangesRef.current,
        activeCommand.from,
        activeCommand.to,
        replacementLength
      );
      replaceMentions(composerMentionsFromRanges(mentionsRef.current, nextRanges), nextRanges);
      editorDocumentRef.current = next.document;
      setEditorDocument(next.document);
      textRef.current = next.text;
      setText(next.text);
      closePalette();
      requestAnimationFrame(() => {
        richEditorRef.current?.focus();
        const editor = composerRootRef.current?.querySelector<HTMLElement>(".composer-rich-editor__content") ?? null;
        setComposerCaretTextOffset(editor, editor?.ownerDocument.getSelection() ?? null, Math.min(next.caret, next.text.length));
      });
      return;
    }
    const typedTrigger = typedPaletteTriggerRef.current;
    const previousText = textRef.current;
    const next = insertNewSessionPaletteDocument(editorDocumentRef.current, typedTrigger, item);
    const previousRanges = typedTrigger !== undefined && previousText === typedTrigger ? [] : inlineMentionRangesRef.current;
    const retainedMentions = composerMentionsFromRanges(mentionsRef.current, previousRanges);
    if (item.mention !== undefined && item.mention.kind !== "message") {
      const mention = item.mention;
      const from = next.text.length - mention.token.length;
      const nextRanges = [...previousRanges, { mentionId: mention.id, from, to: next.text.length }];
      replaceMentions([...retainedMentions.filter((candidate) => candidate.id !== mention.id), mention], nextRanges);
    } else {
      replaceMentions(retainedMentions, previousRanges);
    }
    editorDocumentRef.current = next.document;
    setEditorDocument(next.document);
    textRef.current = next.text;
    setText(next.text);
    closePalette(true);
  };

  const visibleCommandItems = filterComposerPaletteItems(commandItems, commandActivation?.query ?? "");
  const selectedCommandIndex = visibleCommandItems.length === 0
    ? 0
    : Math.min(commandActiveIndex, visibleCommandItems.length - 1);
  useEffect(() => {
    if (visibleCommandItems.length === 0) {
      if (commandActiveIndex !== 0) setCommandActiveIndex(0);
    } else if (commandActiveIndex >= visibleCommandItems.length) {
      setCommandActiveIndex(visibleCommandItems.length - 1);
    }
  }, [commandActiveIndex, visibleCommandItems.length]);

  const captureInlineMentionKey = (event: KeyboardEvent): boolean => {
    if (palette !== "mention" || inlineMentionActivationRef.current === undefined || event.isComposing) return false;
    if (event.altKey || event.ctrlKey || event.metaKey || (event.key === "Tab" && event.shiftKey)) return false;
    const intent = resolveComposerInlineMentionKey(event.key, inlineMentionActiveIndex, inlineMentionResults.items);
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
    const selectedItem = inlineMentionResults.items[intent.index];
    if (selectedItem !== undefined && selectedItem.disabled !== true) selectInlineMention(selectedItem);
    return true;
  };

  const captureTypedCommandKey = (event: KeyboardEvent): boolean => {
    const active = commandActivationRef.current;
    if (palette !== "commands" || active === undefined || event.isComposing) return false;
    if (event.altKey || event.ctrlKey || event.metaKey || (event.key === "Tab" && event.shiftKey)) return false;
    if (visibleCommandItems.length === 0 && (event.key === "Enter" || event.key === "Tab")) {
      event.preventDefault();
      return true;
    }
    const intent = resolveComposerPaletteKey(event.key, selectedCommandIndex, visibleCommandItems.length);
    if (intent === null) return false;
    event.preventDefault();
    if (intent.kind === "close") {
      suppressedCommandFromRef.current = active.from;
      closePalette(true);
      return true;
    }
    if (intent.kind === "move") {
      setCommandActiveIndex(intent.index);
      return true;
    }
    const selectedItem = visibleCommandItems[intent.index];
    if (selectedItem !== undefined) insertPaletteItem(selectedItem);
    return true;
  };

  useEffect(() => {
    if (commandItems.length > 0 || commandActivationRef.current === undefined) return;
    replaceCommandActivation(undefined);
    if (palette === "commands") setPalette(undefined);
  }, [commandItems.length, palette]);

  const addFiles = (files: FileList | readonly File[]): void => {
    if (submitting) return;
    setAttachmentError(undefined);
    const list = [...files];
    const maximumItems = attachmentPolicy.maximumItems;
    const maximumBytes = attachmentPolicy.maximumBytes;
    const available = maximumItems === undefined ? list.length : Math.max(0, maximumItems - attachments.length - browserComments.length);
    const next: AttachmentDraft[] = [];
    for (const file of list.slice(0, available)) {
      const kind = file.type.startsWith("image/") ? "image" as const : "file" as const;
      if ((kind === "image" && !attachmentPolicy.images) || (kind === "file" && !attachmentPolicy.files)) {
        setAttachmentError(t("composer.attachmentUnsupported", { name: file.name }));
        continue;
      }
      if (maximumBytes !== undefined && file.size > maximumBytes) {
        setAttachmentError(t("composer.attachmentTooLarge", { name: file.name, limit: formatBytes(maximumBytes) }));
        continue;
      }
      next.push({ id: randomUuid(), file, kind, ...(kind === "image" ? { previewUrl: URL.createObjectURL(file) } : {}) });
    }
    if (maximumItems !== undefined && list.length > available) setAttachmentError(t("composer.attachmentCount", { count: maximumItems }));
    if (next.length > 0) setAttachments((current) => [...current, ...next]);
  };

  const attachmentPickerAdmission = () => ({
    owner: submissionScope,
    epoch: submissionEpochRef.current,
    connected: controller.state.connectionState === "connected",
    locked: !hydrated || submitting || voice.active,
    images: attachmentPolicy.images,
    files: attachmentPolicy.files
  });
  const startCapture = useRegionCaptureComposer({
    owner: selected?.remoteWorkspace?.kind === "ssh" || workspace?.remoteWorkspace?.kind === "ssh"
      ? undefined : authenticatedConnectionKey(controller.state), root: voiceRoot, policy: attachmentPolicy,
    address: newCaptureAddress({ selection: selection ?? { kind: "unselected" }, providerId: modelSelection?.providerId ?? "",
      modelId: modelSelection?.modelId ?? "", taskModelGroupId: taskModelGroupsAllowed ? taskModelGroupId : undefined,
      contactsDialogue: contactsDialogueRef.current }),
    disabled: externalHistorySelected, locked: !hydrated || hydratedProfileScope !== profileScope || submitting || voice.active,
    close: () => closePalette(false), failed: () => setAttachmentError(t("composer.captureUnavailable")),
    insert: file => { addFiles([file]); richEditorRef.current?.focus("end"); }
  });
  const consumedRegionCapture = useRef<string | undefined>(undefined);
  const pendingCapture = useRef<{ id: string; destination: string } | undefined>(undefined);
  const captureDestination = JSON.stringify([profileScope, controller.state.connectionGeneration, selectionKey, selected?.revision.toString(),
    backend?.instanceGeneration, modelKey, taskModelGroupId, startKind, nativeReference]);
  const preparingCapture = workspacePreparationLoading || worktreePreferenceRelevant && (!ownsWorktreeState || worktreeLoading || worktreePreferenceSaving)
    || !groupCatalogReady;
  useEffect(() => {
    if (!hydrated || hydratedProfileScope !== profileScope || contactsDraft !== undefined || controller.state.connectionState !== "connected"
      || regionCaptureAttachment === undefined || consumedRegionCapture.current === regionCaptureAttachment.id) return;
    const { id } = regionCaptureAttachment;
    if (pendingCapture.current?.id !== id) pendingCapture.current = { id, destination: captureDestination };
    if (pendingCapture.current.destination !== captureDestination) {
      consumedRegionCapture.current = id;
      setDraftError(t("composer.inputUnavailable"));
      onRegionCaptureConsumed?.(id);
      return;
    }
    if (submitting || voice.active || preparingCapture) return;
    consumedRegionCapture.current = id;
    const { action, file, language } = regionCaptureAttachment;
    const translated = isScreenshotLanguage(language) ? screenshotLanguageLabel(language, controller.state.effectiveLocale) : undefined;
    if (action === "translate" && !translated) {
      setDraftError(t("common.unavailable"));
      onRegionCaptureConsumed?.(regionCaptureAttachment.id);
      return;
    }
    if (action === "attach" || action === "ask") {
      addFiles([file]);
      richEditorRef.current?.focus("end");
    } else {
      const prompt = action === "translate" ? t("composer.screenshotTranslate", {
        language: translated!
      })
        : action === "explain" ? t("composer.screenshotExplain") : t("composer.screenshotExtract");
      void submitRef.current(plainTextToComposerDocument(prompt), {
        captureAttachment: { id: regionCaptureAttachment.id, file, kind: "image" }, firstInputDisposition: { kind: "send" }, propagateError: true
      }).catch(error => { if (mountedRef.current) setDraftError(messageOf(error)); });
    }
    onRegionCaptureConsumed?.(regionCaptureAttachment.id);
  }, [regionCaptureAttachment, hydrated, hydratedProfileScope, profileScope, submitting, voice.active, contactsDraft,
    controller.state.connectionState, captureDestination, preparingCapture]);
  const openAttachmentPicker = (
    requirement: ComposerAttachmentPickerRequirement = "either",
    requireConnection = false
  ): void => {
    if (attachmentPicker.open(fileInputRef.current, attachmentPickerAdmission(), requirement, requireConnection)) closePalette();
  };
  const consumeAttachmentPicker = (input: HTMLInputElement): void => {
    const files = attachmentPicker.consume(input, input.files, attachmentPickerAdmission());
    if (files.length > 0) addFiles(files);
  };
  const suggestionDisabled = !hydrated || hydratedProfileScope !== profileScope || submitting || voice.active || recommendationBusy;
  const preview = suggestionDisabled ? undefined : suggestionPreview;
  const dismissPreview = (): boolean => {
    if (!preview) return false;
    setSuggestionPreview(undefined);
    return true;
  };
  useGamepadActions(voiceRoot, submissionScope, "composer", {
    "add-photos": () => { if (!dismissPreview()) openAttachmentPicker("images", true); },
    "add-files": () => { if (!dismissPreview()) openAttachmentPicker("files", true); },
    "open-model-picker": () => {
      if (dismissPreview()) return;
      pageRef.current?.querySelector<HTMLButtonElement>(".model-picker-trigger")?.click();
    }
  });

  const updateInternalDrop = (dataTransfer: DataTransfer, clientX: number, clientY: number): boolean => {
    const state = classifyComposerInternalDrop(dataTransfer, usableWorkspace?.id, mentionPolicy.directories, workspacePathStyle);
    if (state.kind === "none") {
      richEditorRef.current?.routeReferenceDrop({ kind: "cancel" });
      return false;
    }
    setDragging(false);
    if (state.kind === "invalid" || submitting || voice.active) {
      richEditorRef.current?.routeReferenceDrop({ kind: "cancel" });
      return true;
    }
    if (richEditorRef.current?.routeReferenceDrop({ kind: "start" }) !== true) return true;
    richEditorRef.current.routeReferenceDrop({ kind: "move", clientX, clientY });
    return true;
  };

  const consumeInternalDrop = (dataTransfer: DataTransfer, clientX: number, clientY: number): boolean => {
    const state = classifyComposerInternalDrop(dataTransfer, usableWorkspace?.id, mentionPolicy.directories, workspacePathStyle);
    if (state.kind === "none") {
      richEditorRef.current?.routeReferenceDrop({ kind: "cancel" });
      return false;
    }
    setDragging(false);
    if (state.kind !== "ready" || submitting || voice.active) {
      richEditorRef.current?.routeReferenceDrop({ kind: "cancel" });
      return true;
    }
    if (richEditorRef.current?.routeReferenceDrop({ kind: "start" }) !== true
      || richEditorRef.current.routeReferenceDrop({ kind: "commit", clientX, clientY, insertion: state.insertion }) !== true) {
      richEditorRef.current?.routeReferenceDrop({ kind: "cancel" });
      return true;
    }
    closePalette();
    return true;
  };

  useLayoutEffect(() => {
    setDragging(false);
    richEditorRef.current?.routeReferenceDrop({ kind: "cancel" });
    return () => { richEditorRef.current?.routeReferenceDrop({ kind: "cancel" }); };
  }, [profileScope, selectionKey, submitting, usableWorkspace?.id, voice.active]);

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

  const setWorktreeSourceRef = (sourceRef: string | undefined): void => {
    if (!ownsWorktreeState || !selected || worktreePreferenceSavingRef.current || submittingRef.current) return;
    const choice = { owner: worktreeOwnerKey, project: worktreeProject, sourceRef, sparseProfile,
      refreshRemote: !worktreeSourceMissing && refreshWorktreeRemote };
    const preference = currentWorktreeProbe?.sourcePreference;
    // A project checkout or a one-time escape from a running checkout is
    // separate from an explicit source selection in the isolated task form.
    if (!preference || preference.sourceRef === sourceRef || (worktreeMode !== "new" && worktreeMode !== "oneoff")) {
      setWorktreeChoice(choice);
      return;
    }
    const controller = new AbortController();
    sourceWrite.current = controller;
    worktreePreferenceSavingRef.current = true;
    setWorktreePreferenceSaving(true);
    setWorktreeError(undefined);
    void controllerRef.current.setTargetWorktreeSourcePreference(selected.id, preference.revision, sourceRef, controller.signal)
      .then(saved => {
        if (controller.signal.aborted) return;
        setWorktreeProbe(current => current?.sourcePreference?.revision === preference.revision
          ? { ...current, sourcePreference: saved } : current);
        setWorktreeChoice(choice);
      }).catch(() => {
        if (!controller.signal.aborted) setWorktreeError(t("worktreeBar.sourceSaveFailed"));
      }).finally(() => {
        if (sourceWrite.current !== controller) return;
        sourceWrite.current = undefined;
        worktreePreferenceSavingRef.current = false;
        setWorktreePreferenceSaving(false);
      });
  };
  const setRefreshWorktreeRemote = (refreshRemote: boolean): void => {
    setWorktreeChoice(current => ({ owner: worktreeOwnerKey, project: worktreeProject,
      sourceRef: current?.owner === worktreeOwnerKey ? current.sourceRef : undefined, sparseProfile, refreshRemote }));
  };

  const selectWorktreeProfile = (profile: WorktreeSparseProfileSelection | null): void => {
    if (worktreePreferenceSavingRef.current || submittingRef.current || !ownsWorktreeState) return;
    const key = worktreePreferenceKey(pairedPin, currentWorktreeProbe?.repositoryRoot);
    setWorktreeChoice({ owner: worktreeOwnerKey, project: worktreeProject, sourceRef: worktreeSourceRef, refreshRemote: refreshWorktreeRemote, sparseProfile: profile });
    if (!key || !controllerRef.current.setProjectWorktreeProfile) return;
    worktreePreferenceSavingRef.current = true;
    setWorktreePreferenceSaving(true);
    setDraftError(undefined);
    void controllerRef.current.setProjectWorktreeProfile(key, profile).catch((error: unknown) => {
      if (!mountedRef.current) return;
      setWorktreeChoice(current => current?.owner === worktreeOwnerKey ? { ...current, sparseProfile } : current);
      setDraftError(messageOf(error));
    }).finally(() => {
      worktreePreferenceSavingRef.current = false;
      if (mountedRef.current) setWorktreePreferenceSaving(false);
    });
  };

  const changeCheckoutPreference = (scope: "global" | "project", mode: WorktreePreference | "follow"): void => {
    if (worktreePreferenceSavingRef.current || submittingRef.current || !ownsWorktreeState || !projectWorktreeKey) return;
    if (scope === "global" && (!selected || !computerDefault || mode === "follow")) return;
    const pending = new AbortController();
    defaultWrite.current = pending;
    worktreePreferenceSavingRef.current = true;
    setWorktreePreferenceSaving(true);
    setDraftError(undefined);
    const save = async () => {
      if (scope === "global" && selected && computerDefault && mode !== "follow") {
        const saved = await controllerRef.current.setNewTaskCheckoutDefault(selected.id, computerDefault, mode, pending.signal);
        if (pending.signal.aborted) return;
        setWorktreeProbe(current => current?.checkoutDefault?.projectBinding === saved.projectBinding
          && current.checkoutDefault.sequence < saved.sequence ? { ...current, checkoutDefault: saved } : current);
      } else {
        await controllerRef.current.setWorktreePreference(projectWorktreeKey, mode);
      }
      if (!pending.signal.aborted) setHeldCheckout(undefined);
    };
    void save().catch((error: unknown) => {
      if (pending.signal.aborted) return;
      setDraftError(messageOf(error));
      if (scope === "global") setWorktreeProbeRevision(value => value + 1);
    }).finally(() => {
      if (defaultWrite.current !== pending) return;
      defaultWrite.current = undefined;
      worktreePreferenceSavingRef.current = false;
      if (mountedRef.current) setWorktreePreferenceSaving(false);
    });
  };
  const checkoutControls = !wtOneOff && !wtUseMainOnce && !wtExistingWorktree && computerDefault && projectWorktreeKey
    ? <WorktreeDefaults t={t} enabled={worktreeEnabled} disabled={submitting || worktreePreferenceSaving || !worktreeCatalogReady}
        global={computerDefault.mode} atRepositoryRoot={computerDefault.atRepositoryRoot} current={checkoutMode}
        customized={projectWorktreeMode !== undefined || heldMode !== undefined} canDefer={canDeferCheckout} change={changeCheckoutPreference} />
    : undefined;

  const updateWorktreeEnabled = (enabled: boolean): void => {
    if (worktreePreferenceSavingRef.current || submittingRef.current) return;
    worktreePreferenceSavingRef.current = true;
    setWorktreePreferenceSaving(true);
    setDraftError(undefined);
    setPendingIsolation({ owner: worktreeOwnerKey, enabled });
    const persistPromise = controllerRef.current.setProjectWorktreeEnabled(projectWorktreeKey, enabled);
    void persistPromise.catch((error: unknown) => {
      if (mountedRef.current) setDraftError(messageOf(error));
    }).finally(() => {
      worktreePreferenceSavingRef.current = false;
      if (mountedRef.current) {
        setPendingIsolation(undefined);
        setWorktreePreferenceSaving(false);
      }
    });
  };

  const submit = async (
    activeDocument: JSONContent = editorDocumentRef.current,
    options: NewTaskSubmitOptions = {}
  ): Promise<void> => {
    const capture = options.captureAttachment;
    const importing = options.importHistoryOnly === true;
    const queueOffline = controller.state.connectionState === "offline";
    if (!capture && externalHistorySelected !== importing) return;
    const sourceEditorDocument = importing ? emptyComposerDocument() : normalizeComposerDocument(activeDocument, textRef.current);
    const sourceText = composerDocumentPlainText(sourceEditorDocument);
    const draftComments = browserCommentsRef.current;
    const draftAttachments = attachmentsRef.current;
    const useComposer = !capture && !importing;
    const sourceRanges = useComposer ? restoreComposerInlineMentionRanges(sourceText, mentionsRef.current, inlineMentionRangesRef.current) : [];
    const sourceMentions = useComposer ? composerMentionsFromRanges(mentionsRef.current, sourceRanges) : [];
    const sourceBrowserComments = useComposer ? draftComments : [];
    const sourceAttachments = capture ? [capture] : useComposer ? draftAttachments : [];
    const sourceAttachmentsAllowed = importing || (capture ? draftAttachmentsAllowed(sourceAttachments, attachmentPolicy) : attachmentsAllowed);
    const candidateCommand = contactsDraft === undefined && !capture ? composerBuiltInCommand(sourceText, commandOptions) : undefined;
    const parsedCommand = candidateCommand?.kind === "personalDevelopment" && runtimeCommandOwnsApplicationCommand(availableGlobalCommands,
      candidateCommand.mode === "check" ? "joko-make-doctor" : "joko-make") ? undefined : candidateCommand;
    const binding = useComposer && !options.firstInputDisposition ? extensionCommandInDraft(sourceText, extensionCommandRef.current) : undefined;
    if (binding && (binding.contextKey !== suggestionContextKey || parsedCommand || binding.backendId !== backend?.id || binding.targetId !== selected?.id)) {
      setDraftError(t("extensions.recommendationExpired"));
      return;
    }
    const beforeFirstInput = binding && (async (sessionId: string) => {
      const catalog = await controller.getExtension(binding.extensionId, sessionId);
      const extension = resolvePendingExtensionSuggestion({ ...binding, phase: "ready", runtimeSessionId: sessionId }, catalog, {
        backendId: binding.backendId, ...(binding.targetId === undefined ? {} : { targetId: binding.targetId }),
        targets: snapshot.targets, resources: snapshot.resources
      });
      if (!extension) throw new Error(t("extensions.recommendationExpired"));
    });
    const learnCommand = parsedCommand?.kind === "learn" ? parsedCommand : undefined;
    const objectiveCommand = parsedCommand?.kind === "objective" ? parsedCommand : undefined;
    const personalCommand = parsedCommand?.kind === "personalDevelopment" ? parsedCommand : undefined;
    const activeCanSend = personalCommand !== undefined
      ? personalDevelopmentSupported && hydrated && hydratedProfileScope === profileScope && !submitting && !voice.isActive()
      : (queueOffline ? canQueueCreation && !options.firstInputDisposition && useComposer : validContext)
      && modelRouteReady
      && (options.allowEmpty === true || !composerDocumentIsEmpty(sourceEditorDocument) || sourceAttachments.length > 0 || sourceBrowserComments.length > 0)
      && sourceAttachmentsAllowed
      && newTaskMentionsAllowed(sourceMentions, mentionPolicy, usableWorkspace?.id)
      && composerDirectoryReferencesAllowed(sourceEditorDocument, mentionPolicy.directories, usableWorkspace?.id)
      && (queueOffline || worktreeDecisionReady)
      && !(worktreePreferenceRelevant && worktreePreferenceSavingRef.current)
      && fullAccessConfirmationRef.current === undefined
      && !submitting && !voice.isActive();
    if (!contactsReady || !activeCanSend || personalCommand === undefined && selection === undefined || submissionRef.current) {
      if (options.propagateError === true) throw new Error(t("composer.inputUnavailable"));
      return;
    }
    if (personalCommand !== undefined && (!composerDocumentIsPlainTextInvocation(sourceEditorDocument)
      || sourceAttachments.length > 0 || sourceBrowserComments.length > 0 || sourceMentions.length > 0 || extraDirectoryIds.length > 0)) {
      setAttachmentError(t("personalDevelopment.noAttachments")); return;
    }
    if (personalCommand !== undefined && (personalCommand.mode === "check" ? personalCommand.request.length > 0 : !personalCommand.request.trim() || personalCommand.request.length > 4000)) {
      setAttachmentError(t(personalCommand.mode === "check" ? "personalDevelopment.doctorUsage" : "personalDevelopment.usage")); return;
    }
    voiceDictionaryLearning.clear();
    const sourceScope = submissionScope;
    const sourceEpoch = submissionEpochRef.current;
    const ownerDocument = voiceRoot?.ownerDocument;
    const ownerWindow = ownerDocument?.defaultView;
    if (ownerDocument === undefined || ownerWindow === null || ownerWindow === undefined || sourceEpoch === undefined) {
      if (options.propagateError === true) throw new Error(t("composer.inputUnavailable"));
      return;
    }
    const sourceDraft = editorDocumentRef.current;
    const sourceInput: ComposerDraft = {
      text: sourceText,
      ...(useComposer && voiceDictationRef.current && sourceText.trim() !== "" ? { voiceDictation: true } : {}),
      builtinSkillIntent: useComposer ? builtinSkillIntentForText(sourceText, builtinSkillIntentRef.current) : undefined,
      editorDocument: sourceEditorDocument,
      attachments: sourceAttachments,
      browserComments: sourceBrowserComments,
      mentions: sourceMentions,
      inlineMentionRanges: sourceRanges,
      deliveryMode: "prompt",
      ...(canSelectExtraDirectories && useComposer && !onDemand ? { extraDirectoryIds } : {})
    };
    const firstInputDisposition: FirstInputDisposition | undefined = options.firstInputDisposition ?? (learnCommand !== undefined
      ? {
          kind: "learn",
          requestId: randomUuid(),
          backendId: backend!.id,
          instruction: learnCommand.instruction,
          evidence: learnCommand.instruction === "" ? "createdSession" : "freeText",
          application: /^hub:\S*/iu.test(learnCommand.instruction)
            ? { kind: "rejected", reason: "hub" }
            : !composerDocumentIsPlainTextInvocation(sourceEditorDocument)
              || sourceAttachments.length > 0
              || sourceBrowserComments.length > 0
              || sourceMentions.length > 0
              || sourceRanges.length > 0
              || extraDirectoryIds.length > 0
              ? { kind: "rejected", reason: "structured" }
              : { kind: "eligible" }
        }
      : objectiveCommand === undefined
        ? undefined
        : objectiveCommand.action === "open"
          ? {
              kind: "objective",
              source: "slash",
              requestId: randomUuid(),
              action: "open"
            }
          : objectiveCommand.action === "clear"
            ? {
                kind: "objective",
                source: "slash",
                requestId: randomUuid(),
                action: "clear"
              }
            : {
              kind: "objective",
              source: "slash",
              requestId: randomUuid(),
              action: "set",
              text: objectiveCommand.text ?? ""
            });
    const clearDraftOnAccepted = options.clearDraftOnAccepted === true || objectiveCommand !== undefined || personalCommand !== undefined;
    const clearAcceptedSource = (queued = false): boolean => {
      if ((!clearDraftOnAccepted && !queued) || !mountedRef.current
        || editorDocumentRef.current !== sourceDraft || attachmentsRef.current !== sourceAttachments
        || browserCommentsRef.current !== sourceBrowserComments) return false;
      const clearedDocument = emptyComposerDocument();
      if (queued) {
        queuedEmptyDocumentRef.current = clearedDocument;
        latestDraftRef.current = undefined;
        lastSavedDraftRef.current = undefined;
        preparationRef.current = undefined;
        setPreparation(undefined);
      }
      revokeAttachments([...sourceAttachments, ...sourceBrowserComments.map((item) => item.screenshot)]);
      editorDocumentRef.current = clearedDocument;
      textRef.current = "";
      attachmentsRef.current = [];
      browserCommentsRef.current = [];
      setEditorDocument(clearedDocument);
      setText("");
      updateVoiceDictation(false);
      replaceMentions([], []);
      setAttachments([]);
      replaceBrowserComments([]);
      setExtraDirectoryIds([]);
      setAttachmentError(undefined);
      setDraftError(undefined);
      voiceDictionaryLearning.clear();
      return true;
    };
    const allowedPermissions = execution.permissionModes;
    const resolvedPermission = allowedPermissions.includes(permissionMode) ? permissionMode : allowedPermissions[0] ?? "ask";
    let worktree: NewSessionDraft["worktree"] = (queueOffline ? worktreeRequested && !worktreeConfirmedIneligible : effectiveWorktreeEnabled)
      ? {
          ...(worktreeSourceRef === undefined ? {} : { sourceRef: worktreeSourceRef }),
          ...(sparseProfile && { sparseProfile }),
          ...(onDemand && { onDemand: true as const }),
          refreshRemote: refreshWorktreeRemote && (queueOffline || currentWorktreeProbe?.canRefreshRemote === true)
        }
      : undefined;
    const taskModelGroup = selectedGroupId !== undefined && groupRevision !== undefined
      && (firstInputDisposition === undefined || firstInputDisposition.kind === "send") ? {
        groupId: selectedGroupId, expectedRevision: groupRevision,
        hasImages: sourceAttachments.some(attachment => attachment.kind === "image") || sourceBrowserComments.length > 0
      } : undefined;
    if (team && (!teamTarget || queueOffline || personalCommand || firstInputDisposition || importing || capture
      || sourceInput.builtinSkillIntent || !sourceInput.text.trim() || sourceInput.text.trim().length > 32_000)) {
      const error = invalidTeam(controller);
      setDraftError(error.message);
      if (options.propagateError) throw error;
      return;
    }
    const canStageOrdinaryTask = !team && useComposer && !firstInputDisposition && !beforeFirstInput && groupCatalogReady
      && !sourceInput.builtinSkillIntent && !composerBuiltInCommand(sourceText, { learnSupported: true, goalSupported: true, personalDevelopmentSupported: true });
    const stagedDraft: DelayedNewSessionDraft | undefined = selection === undefined ? undefined : {
      selection, expectedTargetRevision: selected?.revision, name: t("session.newName"), nativeStart: { kind: "fresh" },
      providerId: selectedModel?.providerId ?? "", modelId: selectedModel?.modelId ?? "",
      ...(execution.effortSelectable && effort.length > 0 ? { effort } : {}), fastMode: execution.fastModeSelectable && fastMode,
      permissionMode: resolvedPermission, planMode: execution.planModeSupported && planMode,
      ...(taskModelGroup === undefined ? {} : { taskModelGroup }), ...(worktree === undefined ? {} : { worktree })
    };
    const stagedForm = (form: NewSessionLocalDraft, destination: NewSessionDraftSelection): NewSessionLocalDraft => ({ ...form,
      selection: destination, nativeStart: { kind: "fresh" }, preparation: preparationRef.current,
      text: sourceText, editorDocument: sourceEditorDocument, mentions: sourceMentions, inlineMentionRanges: sourceRanges,
      attachments: sourceAttachments, browserComments: sourceBrowserComments, extraDirectoryIds: sourceInput.extraDirectoryIds,
      voiceDictation: sourceInput.voiceDictation,
      worktree: { enabled: worktreeEnabled, refreshRemote: refreshWorktreeRemote, sourceRef: worktreeSourceRef,
        ...(onDemand && { onDemand: true as const }),
        ...(sparseProfile === undefined ? {} : { sparseProfile }),
        ...(worktreeMode === "existing" && wtExistingWorktree ? { linked: { worktreeKey: wtExistingWorktree.worktreeKey, branch: wtExistingWorktree.branch } } : {}) }
    });
    if (queueOffline) {
      const current = latestDraftRef.current;
      if (!taskQueue || !current || !stagedDraft || !canStageOrdinaryTask) return;
      const attempt = {};
      submissionRef.current = attempt;
      submittingRef.current = true;
      setSubmitting(true);
      try {
        await draftSaveChainRef.current;
        if (!mountedRef.current || submissionRef.current !== attempt || submissionScopeRef.current !== sourceScope
          || submissionEpochRef.current !== sourceEpoch || editorDocumentRef.current !== sourceDraft
          || attachmentsRef.current !== draftAttachments || browserCommentsRef.current !== draftComments) return;
        await taskQueue.queue(stagedDraft, stagedForm(current.draft, stagedDraft.selection), lastSavedDraftRef.current, { paired: current.paired });
        if (submissionScopeRef.current === sourceScope && editorDocumentRef.current === sourceDraft) {
          clearAcceptedSource(true);
        }
      } catch (error) {
        if (mountedRef.current && submissionScopeRef.current === sourceScope) setDraftError(messageOf(error));
        if (options.propagateError) throw error;
      } finally {
        if (submissionRef.current === attempt) {
          submissionRef.current = undefined;
          submittingRef.current = false;
          if (mountedRef.current) setSubmitting(false);
        }
      }
      return;
    }
    const clearPaired = pairedReady && useComposer && !firstInputDisposition && controller.openNewComposerDraft
      && sourceDraft === pairedInput.editorDocument && sourceText === pairedInput.text
      ? prepareNewComposerClear(controller.openNewComposerDraft, signal => encodeNewComposerDraft(pairedInput, signal), sha256HexSync)
      : undefined;
    const acceptFirstInput = (acceptance?: FirstInputAcceptance, durableClear = false): void => {
      if (acceptance === undefined) return;
      if (acceptance.kind === "sent" && !durableClear) void clearPaired?.().catch(() => undefined);
      if (!clearDraftOnAccepted) return;
      clearAcceptedSource();
      void provisionalTask.accepted().catch(() => undefined);
    };
    const attempt = {}; submissionRef.current = attempt;
    const request = new AbortController(); submissionAbortRef.current = request;
    let sourceStaged = false;
    const contactsDialogue = contactsDraft === undefined ? undefined : contactsDialogueRef.current;
    const owner: NewSessionSubmissionOwner = {
      ...(team && { team }),
      ownerDocument,
      signal: request.signal,
      ...(capture || importing && (hasInput || extraDirectoryIds.length > 0) ? { preserveSourceDraft: true as const } : {}),
      ...(contactsDialogue === undefined ? {} : { contactsDialogueRequestId: contactsDialogue.requestId }),
      ...(beforeFirstInput === undefined ? {} : { beforeFirstInput }),
      ...(firstInputDisposition === undefined ? {} : { firstInputDisposition }),
      ...(!clearDraftOnAccepted && !clearPaired
        ? {}
        : { onFirstInputAccepted: acceptFirstInput }),
      isCurrent: () => submissionScopeRef.current === sourceScope && submissionEpochRef.current === sourceEpoch && submissionRef.current === attempt
        && !request.signal.aborted && (capture ? captureValidity.current : personalCommand !== undefined ? personalDevelopmentSupported : submissionValidityRef.current)
        && voiceRoot?.isConnected === true && voiceRoot.ownerDocument === ownerDocument && !ownerWindow.closed
        && (sourceStaged ? editorDocumentRef.current === queuedEmptyDocumentRef.current && attachmentsRef.current.length === 0 && browserCommentsRef.current.length === 0
          : editorDocumentRef.current === sourceDraft && attachmentsRef.current === draftAttachments && browserCommentsRef.current === draftComments)
        && newTaskMentionsAllowed(sourceMentions, mentionPolicyRef.current, workspaceIdRef.current)
        && composerDirectoryReferencesAllowed(sourceEditorDocument, mentionPolicyRef.current.directories, workspaceIdRef.current)
    };
    submissionOriginRef.current = owner;
    submittingRef.current = true;
    setSubmitting(true);
    if (personalCommand !== undefined) {
      closePalette(false);
      const close = (): void => {
        if (submissionRef.current !== attempt) return;
        submissionRef.current = undefined; submissionOriginRef.current = undefined;
        submissionAbortRef.current = undefined; request.abort();
        if (mountedRef.current) { setPersonalDevelopmentLaunch(undefined); submittingRef.current = false; setSubmitting(false); }
      };
      const launch: PersonalDevelopmentLaunch = { request: personalCommand.request, targetId: selected?.remoteWorkspace === undefined ? selected?.id ?? "" : "",
        providerId: selectedModel?.providerId ?? "", modelId: selectedModel?.modelId ?? "",
        onClose: close,
        onCreated: (sessionId) => {
          void (async () => {
            try {
              if (!owner.isCurrent()) return;
              const saved = latestDraftRef.current;
              clearAcceptedSource();
              if (saved !== undefined) await enqueueNewSessionDraftSave(draftSaveChainRef, controllerRef, {
                ...saved.draft, text: "", editorDocument: emptyComposerDocument(), attachments: [], browserComments: [], mentions: [], inlineMentionRanges: [], extraDirectoryIds: []
              });
              if (submissionScopeRef.current !== sourceScope || submissionEpochRef.current !== sourceEpoch || request.signal.aborted) return;
              if (sessionId !== undefined) controller.navigate({ kind: "session", sessionId });
              else { controller.navigate({ kind: "settings" }); window.location.hash = "#/settings/about/personalDevelopment"; }
            } finally { close(); }
          })().catch(() => { if (mountedRef.current) setDraftError(t("personalDevelopment.failed")); });
        }
      };
      if (personalCommand.mode === "prepare") setPersonalDevelopmentLaunch(launch);
      else {
        const target = selected?.remoteWorkspace === undefined && selected?.trusted ? selected
          : snapshot.targets.find(target => !target.archived && target.trusted && target.remoteWorkspace === undefined);
        const id = randomUuid(), draft = { mode: "check", request: "", title: t("personalDevelopment.doctorTitle"), targetId: target?.id ?? "",
          providerId: selectedModel?.providerId ?? "", modelId: selectedModel?.modelId ?? "", permissionMode: "ask", fastMode: false, planMode: false };
        void (async () => {
          try {
            const forget = rememberPersonalDevelopmentDoctor(controller, draft, id);
            const report = await controller.startPersonalDevelopmentDoctor(draft, id, request.signal);
            forget(); if (owner.isCurrent()) launch.onCreated(report.sessionId || undefined);
          } catch { if (mountedRef.current && !request.signal.aborted) setDraftError(t("personalDevelopment.actionUnknown")); close(); }
        })();
      }
      return;
    }
    if (selection === undefined) return;
    try {
      await draftSaveChainRef.current;
      if (!owner.isCurrent()) return;
      if (importing && owner.preserveSourceDraft) {
        const latest = latestDraftRef.current;
        if (!latest) throw new Error(t("composer.inputUnavailable"));
        await enqueueNewSessionDraftSave(draftSaveChainRef, { current: latest.controller }, {
          ...latest.draft, text: composerDocumentPlainText(sourceDraft), editorDocument: sourceDraft,
          attachments: draftAttachments, browserComments: draftComments,
          mentions: mentionsRef.current, inlineMentionRanges: inlineMentionRangesRef.current
        });
        if (!owner.isCurrent()) return;
      }
      if (contactsDialogue !== undefined) {
        const latest = latestDraftRef.current;
        if (latest === undefined || latest.draft.contactsDialogue?.requestId !== contactsDialogue.requestId) throw new Error(t("composer.inputUnavailable"));
        await enqueueNewSessionDraftSave(draftSaveChainRef, { current: latest.controller }, {
          ...latest.draft, text: sourceText, editorDocument: sourceEditorDocument, attachments: sourceAttachments,
          browserComments: sourceBrowserComments, mentions: sourceMentions, inlineMentionRanges: sourceRanges
        });
        if (!owner.isCurrent()) return;
      }
      if (!capture && contactsDialogue === undefined && taskModelGroup === undefined && projectConversion && configurationPlanner) {
        const preview = await inspectProjectConfiguration(controller, projectConversion, configurationPlanner, owner.isCurrent).catch(() => undefined);
        if (!owner.isCurrent()) return;
        if (preview && preview.candidates.length > 0) {
          const choice = await new Promise<ProjectConfigurationDecision>(resolve => {
            const abort = () => decide("cancel");
            const decide = (decision: ProjectConfigurationDecision): void => {
              owner.signal.removeEventListener("abort", abort);
              if (mountedRef.current) setConversionDialog(current => current?.decide === decide ? undefined : current);
              resolve(decision);
            };
            owner.signal.addEventListener("abort", abort, { once: true });
            setConversionDialog({ candidates: preview.candidates, ownerDocument, decide });
          });
          if (choice === "cancel" || !owner.isCurrent()) return;
          if (choice !== "skip") {
            if (!await provisionalTask.retire()) throw new Error(t("newTask.projectConversion.preparationPending"));
            if (!owner.isCurrent()) return;
            await applyProjectConfiguration(controller, projectConversion, configurationPlanner, preview, choice, owner.isCurrent);
            if (!owner.isCurrent()) return;
          }
        }
      }
      if (canStageOrdinaryTask && startKind === "fresh" && contactsDialogue === undefined && stagedDraft
        && taskQueue?.canStart?.(stagedDraft.selection) && preparationRef.current?.adoptOperationId === undefined) {
        await provisionalTask.waitForPending();
        await draftSaveChainRef.current;
        if (!owner.isCurrent()) return;
        const latest = latestDraftRef.current;
        if (!latest) throw new Error(t("composer.inputUnavailable"));
        await onSubmit(stagedDraft, sourceInput, { ...owner, preserveSourceDraft: true,
          onFirstInputAccepted: acceptance => acceptFirstInput(acceptance, true),
          queueFirstInput: presentation => taskQueue.queue(stagedDraft, stagedForm(latest.draft, stagedDraft.selection), lastSavedDraftRef.current, {
            paired: latest.paired, presentation: {
              ...presentation,
              staged: () => {
                const profile = controllerRef.current.state.activeProfile;
                if (profile && `${profile.serverId}\u0000${profile.id}` === profileScope) sourceStaged = clearAcceptedSource(true);
              }
            }
          }) });
        return;
      }
      if (!capture && taskModelGroup !== undefined && !await provisionalTask.retire()) {
        throw new Error(t("newTask.projectConversion.preparationPending"));
      }
      let effectiveSelection: NewSessionDraftSelection = selection;
      let effectiveExpectedRevision = selection.kind === "target" ? selected?.revision : undefined;
      if (worktreeApplicable && worktreeMode === "existing" && wtExistingWorktree !== undefined && selected !== undefined) {
        if (!capture && !await provisionalTask.retire()) {
          throw new Error(t("newTask.projectConversion.preparationPending"));
        }
        if (!owner.isCurrent()) return;
        if (typeof controller.resolveTargetLinkedWorktree === "function") {
          const branchCheck = await checkDraftBranchBeforeStart({
            controller,
            targetId: selected.id,
            existingWorktree: wtExistingWorktree,
            signal: owner.signal,
            t
          });
          if (!owner.isCurrent()) return;
          if (!branchCheck.ok) {
            setWorktreeProbeRevision((value) => value + 1);
            throw new Error(branchCheck.errorMessage);
          }
          effectiveSelection = { kind: "target", targetId: branchCheck.resolved.target.id };
          effectiveExpectedRevision = branchCheck.resolved.target.revision;
        }
      }
      if (worktreeModelNaming && worktree && selected?.trusted && selected.remoteWorkspace === undefined && startKind === "fresh"
        && worktreeMode !== "existing" && !capture && !contactsDialogue && !preparationRef.current?.adoptOperationId) {
        const description = firstInputDisposition?.kind === "objective" && firstInputDisposition.action === "set"
          ? firstInputDisposition.text : sourceText;
        const name = await resolveTaskWorktreeName(controller, selected.id, selected.revision, description, owner.signal);
        if (!owner.isCurrent()) return;
        if (name) worktree = { ...worktree, name };
      }
      const prepared = capture || contactsDialogue !== undefined || taskModelGroup !== undefined || worktreeMode === "existing" ? {} : await provisionalTask.take({ targetId: selected?.id ?? "", expectedTargetRevision: selected?.revision,
        name: t("session.newName"), nativeStart: selected !== undefined && startKind === "attach" && nativeSelectionReady
          ? { kind: "attach", reference: selectedNativeSession!.reference } : { kind: "fresh" }, providerId: selectedModel?.providerId ?? "", modelId: selectedModel?.modelId ?? "",
        ...(execution.effortSelectable && effort.length > 0 ? { effort } : {}), fastMode: execution.fastModeSelectable && fastMode,
        permissionMode: resolvedPermission, planMode: execution.planModeSupported && planMode,
        ...(worktree === undefined ? {} : { worktree }) });
      if (!owner.isCurrent()) return;
      await onSubmit({
        ...prepared,
        ...(importing ? { importHistoryOnly: true as const } : {}),
        ...(taskModelGroup === undefined ? {} : { taskModelGroup }),
        selection: effectiveSelection,
        ...(effectiveSelection.kind === "target" && effectiveExpectedRevision !== undefined
          ? { expectedTargetRevision: effectiveExpectedRevision }
          : {}),
        name: contactsDialogue?.name ?? t("session.newName"),
        nativeStart: !capture && selected !== undefined && startKind === "attach" && nativeSelectionReady
          ? { kind: "attach", reference: selectedNativeSession!.reference }
          : { kind: "fresh" },
        providerId: selectedModel?.providerId ?? "",
        modelId: selectedModel?.modelId ?? "",
        ...(execution.effortSelectable && effort.length > 0 ? { effort } : {}),
        fastMode: execution.fastModeSelectable && fastMode,
        permissionMode: resolvedPermission,
        planMode: execution.planModeSupported && planMode,
        ...(worktree === undefined ? {} : { worktree })
      }, sourceInput, owner);
    } catch (error) {
      // App owns the operation banner; the persistent draft intentionally remains.
      if (owner.isCurrent()) setDraftError(messageOf(error));
      if (options.propagateError === true) throw error;
    } finally {
      if (submissionRef.current === attempt) {
        submissionRef.current = undefined;
        submissionOriginRef.current = undefined; submissionAbortRef.current = undefined; request.abort();
        if (mountedRef.current) {
          submittingRef.current = false;
          setSubmitting(false);
        }
      }
    }
  };

  submitRef.current = submit;

  const openObjectiveDialog = (): void => {
    const ownerDocument = voiceRoot?.ownerDocument;
    const submissionEpoch = submissionEpochRef.current;
    if (!goalCommandSupported || ownerDocument === undefined || submissionEpoch === undefined || submittingRef.current) return;
    closePalette(false);
    setObjectiveDialog({
      initialText: composerDocumentPlainText(editorDocumentRef.current).trim(),
      ownerDocument,
      submissionScope,
      submissionEpoch
    });
  };

  const submitObjectiveDialog = async (objectiveText: string, limits: ObjectiveDialogLimits, inheritDefaults = false): Promise<void> => {
    const dialog = objectiveDialog;
    if (dialog === undefined || dialog.ownerDocument !== voiceRoot?.ownerDocument || !goalCommandSupported
      || dialog.submissionScope !== submissionScopeRef.current
      || dialog.submissionEpoch !== submissionEpochRef.current) {
      throw new Error(t("composer.inputUnavailable"));
    }
    await submitRef.current(plainTextToComposerDocument(`/goal ${objectiveText}`), {
      firstInputDisposition: {
        kind: "objective",
        source: "dialog",
        requestId: randomUuid(),
        action: "set",
        text: objectiveText,
        ...(inheritDefaults ? {} : { limits: objectiveLimitsFromDialog(limits) })
      },
      allowEmpty: true,
      propagateError: true,
      clearDraftOnAccepted: true
    });
  };

  useLayoutEffect(() => {
    if (objectiveDialog !== undefined && (
      objectiveDialog.ownerDocument !== voiceRoot?.ownerDocument
      || objectiveDialog.submissionScope !== submissionScope
      || objectiveDialog.submissionEpoch !== submissionEpochRef.current
      || !goalCommandSupported
    )) setObjectiveDialog(undefined);
  }, [goalCommandSupported, objectiveDialog, submissionScope, voiceRoot?.ownerDocument]);

  const replaceSuggestionPrompt = (prompt: string, pending?: PendingExtensionSuggestionView): void => {
    setSuggestionPreview(undefined);
    voiceDictionaryLearning.clear();
    builtinSkillIntentRef.current = undefined;
    extensionCommandRef.current = extensionCommandInDraft(prompt, pending);
    setPrewarmInputIntent(false);
    const nextDocument = plainTextToComposerDocument(prompt);
    editorDocumentRef.current = nextDocument;
    textRef.current = prompt;
    setEditorDocument(nextDocument);
    setText(prompt);
    updateVoiceDictation(false);
    replaceMentions([], []);
    closePalette();
    const latest = latestDraftRef.current;
    if (latest !== undefined) latestDraftRef.current = { ...latest, draft: { ...latest.draft, text: prompt, editorDocument: nextDocument,
      mentions: [], inlineMentionRanges: [], voiceDictation: undefined, builtinSkillIntent: undefined, extensionCommand: extensionCommandRef.current } };
  };

  const fillExtensionSuggestion = (pending: PendingExtensionSuggestionView, extension: ExtensionCatalogEntryView): void => {
    replaceSuggestionPrompt(extensionSuggestionPrompt(extension, pending.recommendation, pending.selectedPrompt, controller.state.effectiveLocale), pending);
    void controller.recordExtensionSuggestionUse(extension.id, extension.revision,
      extension.pendingRecommendation ? extension.addedAt : undefined).then(extensionSuggestions.refreshUsage).catch(() => undefined);
  };

  const selectExtensionSuggestion = (item: HomeTaskSuggestion): void => {
    if (!hydrated || hydratedProfileScope !== profileScope || voice.isActive() || submittingRef.current || submissionRef.current !== undefined
      || recommendationFlightRef.current !== undefined || item.extensionId === undefined || item.recommendationId === undefined
      || item.extensionRevision === undefined || item.owner === undefined || selection === undefined || backend === undefined
      || suggestionContextKey === undefined || latestDraftRef.current === undefined) return;
    const sourceController = controller;
    const contextKey = suggestionContextKey;
    const sourceScope = submissionScopeRef.current;
    const sourceDocument = editorDocumentRef.current;
    const sourceEpoch = submissionEpochRef.current;
    const flight = {}; recommendationFlightRef.current = flight;
    setRecommendationBusy(true);
    setDraftError(undefined);
    const frozenDraft = { ...latestDraftRef.current.draft, editorDocument: editorDocumentRef.current, text: textRef.current,
      mentions: mentionsRef.current, inlineMentionRanges: inlineMentionRangesRef.current, attachments: attachmentsRef.current, browserComments: browserCommentsRef.current };
    const isCurrent = (): boolean => mountedRef.current && recommendationFlightRef.current === flight
      && suggestionContextRef.current === contextKey && submissionScopeRef.current === sourceScope
      && submissionEpochRef.current === sourceEpoch && sourceEpoch !== undefined && pageRef.current?.isConnected === true
      && editorDocumentRef.current === sourceDocument && !voice.isActive() && !submittingRef.current;
    void (async () => {
      const catalog = await sourceController.getExtension(item.extensionId!, suggestionCatalogRuntimeSessionId);
      if (!isCurrent()) return;
      const extension = catalog.extensions.find((entry) => entry.id === item.extensionId);
      const recommendation = extension?.recommendations?.find((entry) => entry.id === item.recommendationId);
      const displayed = extensionSuggestions.extensions.find((entry) => entry.id === item.extensionId)?.recommendations?.find((entry) => entry.id === item.recommendationId);
      if (extension === undefined || extension.revision !== item.extensionRevision || recommendation === undefined || displayed === undefined
        || !sameExtensionRecommendation(recommendation, displayed) || !sameExtensionSuggestionOwner(extension.owner, serializeExtensionSuggestionOwner(item.owner!))) {
        setDraftError(t("extensions.recommendationExpired")); return;
      }
      const pending: PendingExtensionSuggestionView = {
        nonce: randomUuid(), phase: "ready", extensionId: extension.id, extensionRevision: extension.revision.toString(10),
        owner: serializeExtensionSuggestionOwner(extension.owner), recommendation, selectedLabel: item.label, selectedPrompt: item.prompt,
        contextKey, draft: frozenDraft, backendId: backend.id,
        ...(selected === undefined ? {} : { targetId: selected.id })
      };
      const ready = resolvePendingExtensionSuggestion(pending, catalog, { backendId: backend.id, ...(selected === undefined ? {} : { targetId: selected.id }), targets: snapshot.targets, resources: snapshot.resources });
      if (!extensionSuggestionApplicable(extension, { backendId: backend.id, ...(selected === undefined ? {} : { targetId: selected.id }), resources: snapshot.resources })) {
        setDraftError(t("extensions.recommendationExpired")); return;
      }
      if (ready !== undefined) {
        fillExtensionSuggestion(pending, ready);
        return;
      }
      await enqueueNewSessionDraftSave(draftSaveChainRef, { current: sourceController }, frozenDraft);
      if (!isCurrent()) return;
      await sourceController.savePendingExtensionSuggestion({ ...pending, phase: "setup" });
      if (!isCurrent()) {
        await sourceController.compareAndSetPendingExtensionSuggestion({ ...pending, phase: "setup" }); return;
      }
      sourceController.navigate({ kind: "tools", extensionId: extension.id, recommendationNonce: pending.nonce });
    })().catch((error: unknown) => { if (isCurrent()) setDraftError(messageOf(error)); }).finally(() => {
      if (recommendationFlightRef.current === flight) { recommendationFlightRef.current = undefined; if (mountedRef.current) setRecommendationBusy(false); }
    });
  };

  useEffect(() => {
    if (recommendationReturn === undefined || !hydrated || !recommendationRestored || hydratedProfileScope !== profileScope
      || recommendationFlightRef.current !== undefined) return;
    const { pending, document: sourceDocument } = recommendationReturn;
    if (suggestionContextKey === pending.contextKey && (submitting || voice.active)) return;
    const sourceController = controller;
    const sourceScope = submissionScopeRef.current;
    const sourceEpoch = submissionEpochRef.current;
    const flight = {}; recommendationFlightRef.current = flight;
    const request = new AbortController();
    setRecommendationBusy(true);
    const isCurrent = (): boolean => !request.signal.aborted && mountedRef.current && recommendationFlightRef.current === flight
      && suggestionContextRef.current === pending.contextKey && submissionScopeRef.current === sourceScope
      && submissionEpochRef.current === sourceEpoch && sourceEpoch !== undefined && pageRef.current?.isConnected === true
      && editorDocumentRef.current === sourceDocument && !voice.isActive() && !submittingRef.current;
    void (async () => {
      if (suggestionContextRef.current !== pending.contextKey || editorDocumentRef.current !== sourceDocument) {
        await sourceController.compareAndSetPendingExtensionSuggestion(pending);
        if (!request.signal.aborted) { setRecommendationReturn(undefined); setRecommendationRetry(false); setDraftError(t("extensions.recommendationExpired")); }
        return;
      }
      const catalog = await sourceController.getExtension(pending.extensionId, pending.runtimeSessionId, request.signal);
      if (!isCurrent()) return;
      const extension = resolvePendingExtensionSuggestion(pending, catalog, { backendId: pending.backendId,
        ...(pending.targetId === undefined ? {} : { targetId: pending.targetId }), targets: snapshot.targets, resources: snapshot.resources });
      if (extension === undefined) {
        await sourceController.compareAndSetPendingExtensionSuggestion(pending);
        if (isCurrent()) { setRecommendationReturn(undefined); setDraftError(t("extensions.recommendationExpired")); }
        return;
      }
      const consumed = await sourceController.consumePendingExtensionSuggestion(pending.nonce, pending.contextKey);
      if (!isCurrent()) return;
      setRecommendationReturn(undefined);
      if (consumed === undefined) { setDraftError(t("extensions.recommendationExpired")); return; }
      fillExtensionSuggestion(pending, extension);
    })().catch((error: unknown) => {
      if (isCurrent()) { setDraftError(messageOf(error)); setRecommendationRetry(true); }
    }).finally(() => {
      if (recommendationFlightRef.current === flight) { recommendationFlightRef.current = undefined; if (mountedRef.current) setRecommendationBusy(false); }
    });
    return () => {
      request.abort();
      if (recommendationFlightRef.current === flight) {
        recommendationFlightRef.current = undefined;
        setRecommendationBusy(false);
      }
    };
  }, [recommendationReturn, recommendationRestored, hydrated, hydratedProfileScope, profileScope, recommendationRetryRevision, suggestionContextKey, submitting, voice.active, editorDocument]);

  const selectHomeSuggestion = (id: HomeSuggestionId): void => {
    if (submittingRef.current || submissionRef.current !== undefined || voice.isActive() || recommendationFlightRef.current) return;
    replaceSuggestionPrompt(t(homeSuggestionPromptKey(id)));
  };

  const prepareWorktreeDraft = (prompt: string, action: "resolve" | "cleanup" = "resolve"): void => {
    if (suggestionDisabled || submittingRef.current || submissionRef.current || voice.isActive() || recommendationFlightRef.current) return;
    if (action === "cleanup") {
      setRetainedLinkedCheckout(undefined);
      if (linkedCheckoutToRestore) setWorktreeError(undefined);
      setWtExistingWorktree(undefined);
      setWtOneOff(false);
      setWtUseMainOnce(true);
    }
    replaceSuggestionPrompt(prompt);
    window.requestAnimationFrame(() => richEditorRef.current?.focus("end"));
  };

  const handleEditorKeyDown = (event: KeyboardEvent, activeDocument: JSONContent): boolean => {
    if (captureInlineMentionKey(event)) return true;
    if (captureTypedCommandKey(event)) return true;
    const intent = resolveComposerEnterIntent({
      key: event.key,
      shiftKey: event.shiftKey,
      altKey: event.altKey,
      metaKey: event.metaKey,
      ctrlKey: event.ctrlKey,
      repeat: event.repeat,
      isComposing: event.isComposing
    }, controller.state.preferences.composerSendShortcut, enterBehavior(activeDocument));
    if (intent === null || intent === "native") return false;
    event.preventDefault();
    if (intent !== "ignore") void submit(activeDocument);
    return true;
  };

  const preventDrag = (event: DragEvent): void => {
    event.preventDefault();
    event.stopPropagation();
  };

  const selectPermissionMode = (mode: PermissionMode): void => {
    if (submitting || !execution.permissionModes.includes(mode)) return;
    if (mode !== "bypassPermissions" || permissionMode === "bypassPermissions") {
      retireFullAccessConfirmation();
      setPermissionMode(mode);
      return;
    }
    const ownerDocument = voiceRoot?.ownerDocument;
    const ownerWindow = ownerDocument?.defaultView;
    if (!hydrated || ownerDocument === undefined || ownerWindow === null || ownerWindow === undefined || ownerWindow.closed) return;
    const confirmation: FullAccessConfirmation = { scope: fullAccessConfirmationScope, ownerDocument };
    fullAccessConfirmationRef.current = confirmation;
    setFullAccessConfirmation(confirmation);
  };

  const confirmFullAccess = (confirmation: FullAccessConfirmation): void => {
    const ownerDocument = voiceRoot?.ownerDocument;
    const ownerWindow = ownerDocument?.defaultView;
    const current = fullAccessConfirmationRef.current;
    if (current !== confirmation
      || confirmation.scope !== fullAccessConfirmationScopeRef.current
      || confirmation.ownerDocument !== ownerDocument
      || ownerWindow === null
      || ownerWindow === undefined
      || ownerWindow.closed
      || submitting
      || !execution.permissionModes.includes("bypassPermissions")) {
      retireFullAccessConfirmation(confirmation);
      return;
    }
    retireFullAccessConfirmation(confirmation);
    setPermissionMode("bypassPermissions");
  };

  const paletteInAddMenu = palette !== undefined
    && typedPaletteTriggerRef.current === undefined
    && commandActivation === undefined;
  const activeFullAccessConfirmation = fullAccessConfirmation?.scope === fullAccessConfirmationScope
    ? fullAccessConfirmation
    : undefined;
  const visibleRecentProjects = controller.state.connectionState === "connected" && recentProjects?.owner === profileScope
    ? recentProjects.entries.filter(entry => !retiredNewTaskProject(snapshot, entry.targetId)) : [];
  const recentOptions = visibleRecentProjects.map((entry) => {
    const target = resolveRecentProject(entry, snapshot);
    return { entry, available: target !== undefined && target.error === undefined
      && activeTargets.some((candidate) => candidate.id === target.id)
      && snapshot.backends.some((candidate) => candidate.id === target.backendId
        && candidate.health !== "unavailable" && candidate.capabilities.get("input.text")?.supported === true) };
  });
  const recentlyShownTargets = new Set(recentOptions.filter((option) => option.available).map((option) => option.entry.targetId));
  const projectPickerOptions = projectTargets.filter((target) => !recentlyShownTargets.has(target.id)).map((target) => {
    const targetWorkspace = snapshot.workspaces.find((candidate) => candidate.id === target.workspaceId);
    const sshWorkspace = target.remoteWorkspace?.kind === "ssh" ? target.remoteWorkspace : undefined;
    const hostSource = sshWorkspace === undefined ? undefined
      : snapshot.targets.find((candidate) => candidate.id === sshWorkspace.hostTargetId);
    const location = target.remoteWorkspace === undefined
      ? targetWorkspace?.serverPath || target.workspaceName
      : sshWorkspace === undefined
        ? target.remoteWorkspace.workspaceRoot
        : `${hostSource?.name ?? sshWorkspace.hostTargetId} / ${sshWorkspace.hostId} · ${sshWorkspace.workspaceRoot}`;
    const available = activeTargets.some((candidate) => candidate.id === target.id)
      && target.error === undefined && targetWorkspace !== undefined && targetWorkspace.targetId === target.id;
    return { value: newSessionSelectionValue({ kind: "target" as const, targetId: target.id }),
      name: `${target.name}${available ? "" : ` · ${t("newTask.unavailable")}`}`, location, disabled: !available };
  });
  const dialoguePickerOptions = eligibleDialogueBackends.map((candidate) => ({
    value: newSessionSelectionValue({ kind: "dialogue" as const, backendId: candidate.id }),
    name: `${t("newTask.dialogue")} · ${candidate.name}`
  }));
  const selectProjectPickerValue = (value: string): void => {
    const next = parseNewSessionSelection(value, projectTargets, eligibleDialogueBackends);
    if (next === undefined) return;
    setSelection(next);
    setStartKind("fresh");
    setNativeReference("");
    setNativeSelectionWarning(undefined);
  };
  const selectRecentProject = (entry: RecentProject): boolean => {
    const current = controllerRef.current.state;
    if (current.connectionState !== "connected" || current.route.kind !== "newSession"
      || current.activeProfile === undefined || `${current.activeProfile.serverId}\u0000${current.activeProfile.id}` !== profileScope
      || current.snapshot.generation !== snapshot.generation) return false;
    const target = resolveRecentProject(entry, current.snapshot);
    if (target === undefined || target.error !== undefined
      || !newSessionTargets([target], current.snapshot.settings.backendSettings).some((candidate) => candidate.id === target.id)
      || !current.snapshot.backends.some((candidate) => candidate.id === target.backendId
        && candidate.health !== "unavailable" && candidate.capabilities.get("input.text")?.supported === true)) {
      setRecentProjectsError(t("newTask.projectUnavailable"));
      return false;
    }
    selectProjectPickerValue(newSessionSelectionValue({ kind: "target", targetId: target.id }));
    return true;
  };

  const draftSelectionHydrating = (!hydrated || hydratedProfileScope !== profileScope) && requestedSelection === undefined;
  const draftModelHydrating = (!hydrated || hydratedProfileScope !== profileScope) && initialModel === undefined;

  return <main ref={pageRef} className="new-task-page" onPasteCapture={() => setPrewarmInputIntent(true)} onDropCapture={() => setPrewarmInputIntent(true)}>
    <header className="new-task-page__header">
      {!navigationOpen && <IconButton label={t("a11y.openNavigation")} onClick={onOpenNavigation}><Menu aria-hidden="true" /></IconButton>}
      <div className="new-task-context" aria-label={t("session.newDescription")}>
        {contactsDraft !== undefined ? <div className="new-task-context__control">
          <SelectControl aria-label={t("controls.backend")} value={selection?.kind === "dialogue" ? selection.backendId : ""}
            disabled={!hydrated || submitting || controller.state.connectionState !== "connected"}
            onChange={(event) => {
              const value = event.currentTarget.value;
              if (!eligibleDialogueBackends.some(candidate => candidate.id === value)) return;
              setContactsTrust(undefined);
              setSelection({ kind: "dialogue", backendId: value });
            }}>
            <option value="" disabled>{t("contacts.organizeChooseBackend")}</option>
            {eligibleDialogueBackends.map(candidate => <option key={candidate.id} value={candidate.id}>{candidate.name}</option>)}
          </SelectControl>
        </div> : <NewTaskProjectPicker value={draftSelectionHydrating ? "" : selectionKey}
          selectedName={draftSelectionHydrating ? t("common.loading") : (selected?.name ?? (selection?.kind === "dialogue" ? `${t("newTask.dialogue")} · ${backend?.name ?? ""}` : t("session.noProjects")))}
          projects={projectPickerOptions} dialogues={dialoguePickerOptions} recent={recentOptions}
          ownerKey={`${profileScope}\u0000${snapshot.generation}`}
          requestId={hydrated && hydratedProfileScope === profileScope ? openPickerRequestId : undefined}
          disabled={submitting || !hydrated || projectBrowsePending || controller.state.connectionState !== "connected"}
          canBrowse={localProjectPickerOwner(controller) !== undefined}
          error={recentProjectsError} onOpen={loadRecentProjects}
          onChoose={selectProjectPickerValue} onChooseRecent={selectRecentProject} onRemoveRecent={removeRecentProject}
          onBrowse={browseProjectDirectory} onAdd={() => {
            setProjectEditorInitialDirectory(undefined);
            setProjectCreateError(undefined);
            setProjectEditorOpen(true);
          }} onAddRemote={() => { setRemoteProjectCreateError(undefined); setRemoteProjectEditorOpen(true); }} t={t} />}
        {canDiscover && <label className="new-task-context__control new-task-context__control--native">
          <span className="sr-only">{t("session.startMode")}</span>
          <SelectControl value={startKind} disabled={submitting} onChange={(event) => { const next = event.target.value as "fresh" | "attach"; setStartKind(next); setNativeSelectionWarning(undefined); if (next === "fresh") setNativeReference(""); }}>
            <option value="fresh">{t("session.startFresh")}</option>
            <option value="attach" disabled={!canAttach}>{t("session.startAttach")}</option>
          </SelectControl>
        </label>}
      </div>
      <IconButton label={t("common.close")} disabled={submitting} onClick={onClose}><X aria-hidden="true" /></IconButton>
    </header>

    <ProjectEditor open={projectEditorOpen} onCreated={targetId => {
      setSelection({ kind: "target", targetId });
      setStartKind("fresh");
      setNativeReference("");
      setNativeSelectionWarning(undefined);
      setProjectEditorInitialDirectory(undefined);
      setProjectEditorOpen(false);
    }} initialDirectory={projectEditorInitialDirectory} controller={controller} snapshot={snapshot} t={t} saving={projectCreatePending} error={projectCreateError} onClose={() => { projectCreateEpochRef.current += 1; setProjectEditorOpen(false); setProjectEditorInitialDirectory(undefined); setProjectCreatePending(false); setProjectCreateError(undefined); }} onSave={createProject} />
    <RemoteProjectEditor open={remoteProjectEditorOpen} controller={controller} snapshot={snapshot}
      restoreFocusFallback={() => pageRef.current?.querySelector<HTMLElement>(".new-task-project-picker__trigger") ?? null}
      initialBackendId={backend?.id} eligibleTargetIds={new Set(activeTargets.map((target) => target.id))}
      saving={remoteProjectCreatePending} error={remoteProjectCreateError} t={t}
      onClose={() => { remoteProjectCreateEpochRef.current += 1; setRemoteProjectEditorOpen(false); setRemoteProjectCreatePending(false); setRemoteProjectCreateError(undefined); }}
      onSave={createRemoteProject} onChooseExisting={(targetId) => {
        const current = controllerRef.current.state;
        const target = current.snapshot.targets.find((candidate) => candidate.id === targetId);
        if (current.connectionState !== "connected" || current.route.kind !== "newSession" || target === undefined
          || !newSessionTargets([target], current.snapshot.settings.backendSettings).some((candidate) => candidate.id === target.id)) return;
        setSelection({ kind: "target", targetId });
        setStartKind("fresh");
        setNativeReference("");
        setNativeSelectionWarning(undefined);
        setRemoteProjectEditorOpen(false);
      }} />

    <div className="new-task-page__scroll">
      <section className="new-task-page__content" aria-labelledby="new-task-title">
        <h1 className="new-task-heading" id="new-task-title">{t(contactsDraft === undefined ? "nav.newTask" : "contacts.organize")}</h1>

        {contactsDraft !== undefined && contactsOwnerCurrent && <label className="check-row">
          <CheckboxControl checked={contactsReady} disabled={!hydrated || backend === undefined || submitting || controller.state.connectionState !== "connected"}
            onChange={(event) => {
              const connectionGeneration = controller.state.connectionGeneration;
              setContactsTrust(event.currentTarget.checked && connectionGeneration !== undefined && backend !== undefined
                ? { connectionGeneration, backendId: backend.id } : undefined);
            }} />
          <span><strong>{t("contacts.organizeTrust", { node: controller.state.activeProfile?.name ?? "" })}</strong>
            <small>{t("projects.trustWarning")}</small></span>
        </label>}

        {selection?.kind === "target" && workspacePreparationLoading && <div className="new-task-warning" role="status"><FolderKanban aria-hidden="true" /><span>{t("newTask.workspaceChecking")}</span></div>}
        {selection?.kind === "target" && !workspacePreparationLoading && (targetStaticUnavailableReason ?? currentWorkspacePreparationError) !== undefined && <div className="new-task-warning" role="alert"><AlertTriangle aria-hidden="true" /><span>{targetStaticUnavailableReason ?? currentWorkspacePreparationError}</span>{targetStaticReady && currentWorkspacePreparationError !== undefined && <Button tone="ghost" disabled={submitting} onClick={() => setWorkspacePreparationRevision((value) => value + 1)}>{t("common.retry")}</Button>}</div>}
        {selected !== undefined && targetWorkspaceReady && !selected.trusted && <div className="new-task-warning" role="status"><AlertTriangle aria-hidden="true" /><span>{t("session.projectInert")}</span></div>}
        {draftError !== undefined && <div className="new-task-warning" role="alert"><AlertTriangle aria-hidden="true" /><span>{draftError}</span></div>}
        {recommendationRetry && <Button disabled={recommendationBusy} onClick={() => { setRecommendationRetry(false); if (recommendationReturn === undefined) setRecommendationHydrationRetryRevision((value) => value + 1); else setRecommendationRetryRevision((value) => value + 1); }}>{t("common.retry")}</Button>}
        {projectBrowseError !== undefined && <div className="new-task-warning" role="alert"><AlertTriangle aria-hidden="true" /><span>{projectBrowseError}</span></div>}
        {onDemandUnavailable && <div className="new-task-worktree__recovery" role="alert">
          <p className="inline-error">{t("worktreeBar.unavailable")}</p>
          <button type="button" disabled={submitting || worktreePreferenceSaving}
            onClick={() => updateWorktreeEnabled(true)}>{t("worktreeBar.immediate")}</button>
        </div>}
        {worktreeRequested && sourcePreference?.sourceRef && sourcePreference.sourceRef !== worktreeSourceRef
          && worktreeSources.some(source => source.ref === sourcePreference.sourceRef)
          && <div className="new-task-worktree__recovery">
            <button type="button" disabled={submitting || worktreePreferenceSaving}
              onClick={() => setWorktreeSourceRef(sourcePreference.sourceRef)}>
              {t("worktreeBar.useSavedBranch", { branch: sourcePreference.sourceRef })}
            </button>
          </div>}
        {worktreeRequested && worktreeSourceMissing && <div className="new-task-worktree__recovery" role="alert">
          <p className="inline-error">{worktreeSourceRef}: {t("common.unavailable")}</p>
          {suggestedWorktreeSource && <button type="button" disabled={submitting || worktreePreferenceSaving}
            onClick={() => setWorktreeSourceRef(suggestedWorktreeSource.ref)}>{t("worktree.source")} {suggestedWorktreeSource.name}</button>}
          <button type="button" disabled={submitting} onClick={() => setWorktreeProbeRevision(value => value + 1)}>{t("worktree.retry")}</button>
        </div>}
        {showWorktreeControls && (supportsWorktreeWorkspaceSummary && selected !== undefined ? (
          <NewTaskWorktreeBar
            key={worktreeOwnerKey}
            controller={controller}
            targetId={selected.id}
            ownerKey={worktreeOwnerKey}
            probe={currentWorktreeProbe}
            sources={worktreeSources}
            summary={currentWorktreeSummary}
            loading={worktreeLoading}
            error={worktreeError}
            probeNeedsRetry={worktreeProbeNeedsRetry}
            eligibilityMessage={currentWorktreeProbe !== undefined && currentWorktreeProbe.eligibility !== "eligible" ? t(worktreeEligibilityMessage(currentWorktreeProbe.eligibility)) : undefined}
            projectWorktreeEnabled={worktreeEnabled}
            onDemand={onDemand}
            checkoutControls={checkoutControls}
            wtExistingWorktree={wtExistingWorktree}
            wtOneOff={wtOneOff}
            wtUseMainOnce={wtUseMainOnce}
            worktreeSourceRef={worktreeSourceRef}
            refreshWorktreeRemote={!worktreeSourceMissing && refreshWorktreeRemote}
            clutterSnoozed={worktreeClutterSnoozed}
            disabled={submitting || worktreePreferenceSaving}
            t={t}
            onRetryProbe={() => setWorktreeProbeRevision((value) => value + 1)}
            onSetProjectWorktreeEnabled={updateWorktreeEnabled}
            onSelectExistingWorktree={value => { setRetainedLinkedCheckout(undefined); if (linkedCheckoutToRestore) setWorktreeError(undefined); setWtExistingWorktree(value); }}
            onSetOneOff={value => { setRetainedLinkedCheckout(undefined); if (linkedCheckoutToRestore) setWorktreeError(undefined); setWtOneOff(value); }}
            onSetUseMainOnce={value => { setRetainedLinkedCheckout(undefined); if (linkedCheckoutToRestore) setWorktreeError(undefined); setWtUseMainOnce(value); }}
            onSelectSourceRef={setWorktreeSourceRef}
            onSetRefreshRemote={setRefreshWorktreeRemote}
            onRefreshWorkspaceSummary={() => setWorktreeProbeRevision((value) => value + 1)}
            onBranchUpdated={async signal => {
              const sequence = worktreeProbeSequenceRef.current;
              const [sources, summary] = await Promise.all([
                controller.listTargetWorktreeSources(selected.id, signal),
                controller.getTargetWorktreeWorkspaceSummary(selected.id, signal)
              ]);
              if (signal.aborted || sequence !== worktreeProbeSequenceRef.current || summary.targetId !== selected.id) return;
              setWorktreeSources(sources);
              setWorktreeSummary(summary);
            }}
            onSnoozeClutter={() => {
              if (typeof controller.snoozeWorktreeClutter === "function") {
                void controller.snoozeWorktreeClutter(selected.id);
              }
            }}
            onPrepareDraft={suggestionDisabled ? undefined : prepareWorktreeDraft}
          />
        ) : <section className="new-task-worktree" aria-labelledby="new-task-worktree-title">
          <header>
            <span><GitBranch aria-hidden="true" /><strong id="new-task-worktree-title">{t("worktree.title")}</strong></span>
            <label className="new-task-worktree__toggle">
              <CheckboxControl
                checked={worktreeEnabled}
                disabled={submitting || worktreePreferenceSaving || (!worktreeEligible && !worktreeEnabled)}
                onChange={(event) => updateWorktreeEnabled(event.target.checked)}
              />
              <span>{t("worktree.enable")}</span>
            </label>
          </header>
          {checkoutControls}
          {worktreeLoading && <p className="muted" role="status">{t("worktree.checking")}</p>}
          {worktreeError !== undefined && <div className="new-task-worktree__recovery" role={worktreeEnabled ? "alert" : "status"}><p className={worktreeEnabled ? "inline-error" : "muted"}>{worktreeError}</p><button type="button" disabled={submitting || worktreeLoading} onClick={() => setWorktreeProbeRevision((value) => value + 1)}>{t("worktree.retry")}</button></div>}
          {!worktreeLoading && worktreeError === undefined && currentWorktreeProbe !== undefined && currentWorktreeProbe.eligibility !== "eligible" && (worktreeProbeNeedsRetry
            ? <div className="new-task-worktree__recovery" role={worktreeEnabled ? "alert" : "status"}><p className={worktreeEnabled ? "inline-error" : "muted"}>{t(worktreeEligibilityMessage(currentWorktreeProbe.eligibility))}</p><button type="button" disabled={submitting} onClick={() => setWorktreeProbeRevision((value) => value + 1)}>{t("worktree.retry")}</button></div>
            : <p className="muted">{t(worktreeEligibilityMessage(currentWorktreeProbe.eligibility))}</p>)}
          {worktreeEligible && <div className="new-task-worktree__options">
            <label>
              <span>{t("worktree.source")}</span>
              <SelectControl value={(worktreeSourceMissing ? suggestedWorktreeSource?.ref : worktreeSourceRef) ?? ""} disabled={submitting || worktreePreferenceSaving || worktreeSources.length === 0} onChange={(event) => setWorktreeSourceRef(event.target.value || undefined)}>
                {worktreeSources.length === 0 && <option value="">{worktreeProbe?.currentBranch ?? t("worktree.defaultSource")}</option>}
                {worktreeSources.map((source) => <option value={source.ref} key={`${source.ref}\u0000${source.commit}`}>{source.name}{source.current ? ` · ${t("worktree.current")}` : ""}</option>)}
              </SelectControl>
            </label>
            {currentWorktreeProbe?.canRefreshRemote && <label className="new-task-worktree__refresh"><CheckboxControl checked={!worktreeSourceMissing && refreshWorktreeRemote} disabled={submitting} onChange={(event) => setRefreshWorktreeRemote(event.target.checked)} /><span>{t("worktree.refreshRemote")}</span></label>}
            {worktreeCatalogReady && !worktreeSourceMissing && worktreeSourceRef && typeof controller.getTargetWorktreeBranchStatus === "function" && <WorktreeBranchSync
              key={JSON.stringify([controller.state.activeProfile?.id, controller.state.activeProfile?.serverId, controller.state.connectionGeneration, selected?.id, selected?.revision?.toString(), worktreeSourceRef])}
              api={controller} ownerKey={JSON.stringify([controller.state.activeProfile?.id, controller.state.activeProfile?.serverId, controller.state.activeProfile?.deviceId, controller.state.activeProfile?.endpointPublicKey, selected?.revision?.toString()])}
              targetId={selected!.id} sourceRef={worktreeSourceRef} disabled={submitting} t={t}
              onResolveDivergence={suggestionDisabled ? undefined : prepareWorktreeDraft}
              onUpdated={async signal => { const sources = await controller.listTargetWorktreeSources(selected!.id, signal); if (!signal.aborted) setWorktreeSources(sources); }} />}
          </div>}
        </section>)}
        {worktreeRequested && worktreeCatalogReady && <WorktreeProfileField
          catalog={currentWorktreeProbe?.sparseProfiles} value={sparseProfile} t={t}
          disabled={submitting || worktreePreferenceSaving} onChange={selectWorktreeProfile}
          onRetry={() => setWorktreeProbeRevision(value => value + 1)} />}
        {worktreeProfileMissing && worktreeConfirmedIneligible && <div className="new-task-worktree__recovery" role="alert">
          <p className="inline-error">{t("worktree.profileChanged")}</p>
          <button type="button" disabled={submitting} onClick={() => setWorktreeProbeRevision(value => value + 1)}>{t("worktree.retry")}</button>
          <button type="button" disabled={submitting || worktreePreferenceSaving} onClick={() => updateWorktreeEnabled(false)}>{t("worktree.profileMain")}</button>
        </div>}
        {startKind === "attach" && selected !== undefined && <section className="native-session-picker new-task-native" aria-label={t("session.nativeSessions")}>
          {currentNativeLoading && <p className="muted">{t("common.loading")}</p>}
          {currentNativeError !== undefined && <div className="new-task-native__recovery" role="alert"><p className="inline-error">{currentNativeError}</p><button type="button" disabled={submitting || currentNativeLoading} onClick={() => setNativeDiscoveryRevision((value) => value + 1)}>{t("session.nativeRetry")}</button></div>}
          {currentNativeSelectionWarning !== undefined && <div className="new-task-native__recovery" role="alert"><p className="inline-error">{currentNativeSelectionWarning}</p><button type="button" disabled={submitting || currentNativeLoading} onClick={() => setNativeDiscoveryRevision((value) => value + 1)}>{t("session.nativeRetry")}</button></div>}
          {!currentNativeLoading && currentNativeError === undefined && currentNativeDiscoveryState === "ready" && currentNativeSessions.length === 0 && <p className="muted">{t("session.noNativeSessions")}</p>}
          {currentNativeSessions.map((candidate) => {
            const disabled = !canAttach || candidate.state === "error" || candidate.boundSessionId !== undefined;
            return <label className={nativeReference === candidate.reference ? "is-active" : ""} key={candidate.reference}>
              <RadioControl name="new-task-native-session" value={candidate.reference} checked={nativeReference === candidate.reference} disabled={submitting || disabled} onChange={() => { setNativeReference(candidate.reference); setNativeSelectionWarning(undefined); }} />
              <span><strong>{candidate.name || candidate.id || t("common.unknown")}</strong>
                {candidate.externalHistory && <small>{t("session.piHistorySource", { id: candidate.id })}</small>}
                <small>{t("session.nativeMeta", { count: candidate.messageCount, time: candidate.modifiedAt > 0 ? formatRelativeTime(candidate.modifiedAt, controller.state.effectiveLocale) : t("common.unknown") })}</small><small>{candidate.workspaceRoot}</small>{candidate.boundSessionId !== undefined && <em>{t("session.nativeBound", { id: candidate.boundSessionId })}</em>}{candidate.state === "error" && <em>{t("session.nativeError")}</em>}</span>
            </label>;
          })}
          {externalHistorySelected && nativeSelectionReady && <>
            <p>{t("session.piHistoryReview")}</p>
            <Button type="button" disabled={!canCreateTask || voice.active} onClick={() => {
              void submit(undefined, { importHistoryOnly: true, allowEmpty: true });
            }}>{t("session.importPiHistory")}</Button>
          </>}
        </section>}

        {hydrated && hydratedProfileScope === profileScope && (team || teamTarget || teamDialogue) && <NewTaskTeamEditor
          key={profileScope} controller={controller} t={t} lead={teamTarget || undefined}
          dialogueBackendId={teamDialogue || undefined} onDialogue={targetId => setSelection({ kind: "target", targetId })}
          team={team} onChange={setTeam} disabled={submitting || voice.active}
          providerId={selectedModel?.providerId ?? ""} modelId={selectedModel?.modelId ?? ""} />}
        <div className="new-task-composer-wrap">
          {hostUiReview && suggestionContextKey && hydrated && hydratedProfileScope === profileScope && startKind === "fresh"
            && (selection?.kind === "dialogue" || selected?.trusted && !selected.remoteWorkspace)
            && <ExtensionControlReview proactive controller={controller} t={t} extension={hostUiReview}
              scope={suggestionContextKey} disabled={submitting || voice.active} />}
          {taskQueue && queuedCreations.length > 0 && <section className="new-task-outbox" aria-label={t("newTask.outbox.title")}>
            <ul>
              {queuedCreations.map(item => <li key={item.operationId}>
                <span><strong>{item.preview}</strong><small>{t(`newTask.outbox.${item.state}`)}</small></span>
                {item.canCancel && <Button type="button" disabled={submitting} onClick={() => {
                  void taskQueue.cancel(item.operationId).catch(error => setDraftError(messageOf(error)));
                }}>{t("common.cancel")}</Button>}
                {(!item.canCancel && item.state !== "creating" && item.state !== "cancelling") && <Button
                  type="button" disabled={!hydrated || hydratedProfileScope !== profileScope || submitting || hasInput || !!preparation || voice.active} onClick={() => {
                    if (!submissionEpochRef.current || submittingRef.current || queuedRestoreRef.current) return;
                    // The restore transaction now owns the draft. Neither the old
                    // editor timer nor unmount may queue an empty save behind it.
                    const restore = Symbol();
                    queuedRestoreRef.current = restore;
                    submittingRef.current = true;
                    setRestoringQueuedDraft(true);
                    latestDraftRef.current = undefined;
                    const current = () => mountedRef.current && queuedRestoreRef.current === restore;
                    void draftSaveChainRef.current.then(async () => {
                      if (!current()) return;
                      await taskQueue.restore(item.operationId);
                      if (!current()) return;
                      setHydrated(false);
                      setHydratedProfileScope(undefined);
                      if (initialTargetId !== undefined || initialDialogueBackendId !== undefined) controllerRef.current.navigate({ kind: "newSession" });
                      else setRestoredQueueRevision(value => value + 1);
                    }).catch(error => {
                      if (current()) setDraftError(messageOf(error));
                    }).finally(() => {
                      if (!current()) return;
                      queuedRestoreRef.current = undefined;
                      submittingRef.current = false;
                      setRestoringQueuedDraft(false);
                    });
                  }}>{t("composer.restoreQueuedInput")}</Button>}
              </li>)}
            </ul>
          </section>}
          {submitting && effectiveWorktreeEnabled && <div className="new-task-worktree__creating" role="status" aria-live="polite" aria-atomic="true"><GitBranch aria-hidden="true" /><span><strong>{t("worktree.creating")}</strong><small>{t("worktree.creatingDescription")}</small></span></div>}
          <div
            ref={bindComposer}
            className={cx("composer new-task-composer", dragging && "is-dragging")}
            aria-busy={submitting}
            onMouseDown={(event) => {
              if (event.button !== 0) return;
              const editorDom = event.currentTarget.querySelector("[data-composer-editor='true']");
              if (!isComposerBlankPointerTarget(event.target, event.currentTarget, editorDom, event)) return;
              event.preventDefault();
              richEditorRef.current?.focusFromBlankSurface();
            }}
            onDragEnter={(event) => {
              preventDrag(event);
              if (updateInternalDrop(event.dataTransfer, event.clientX, event.clientY)) event.dataTransfer.dropEffect = submitting || voice.active ? "none" : "copy";
              else if (!submitting && !voice.active) setDragging(true);
            }}
            onDragOver={(event) => {
              preventDrag(event);
              if (updateInternalDrop(event.dataTransfer, event.clientX, event.clientY)) event.dataTransfer.dropEffect = submitting || voice.active ? "none" : "copy";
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
              if (!submitting) addFiles(event.dataTransfer.files);
            }}
          >
            {dragging && <div className="composer__drop"><Paperclip aria-hidden="true" /><span>{t("composer.drop")}</span></div>}
            {browserComments.length > 0 && (
              <details className="browser-comment-chip">
                <summary><MessageSquarePlus aria-hidden="true" /><span>{t("composer.browserComments", { count: browserComments.length })}</span><small>{t("composer.browserCommentsPreview")}</small></summary>
                <div className="browser-comment-chip__preview">
                  {browserComments.map((item) => (
                    <article key={item.id}>
                      {item.screenshot.previewUrl === undefined ? <ImageIcon aria-hidden="true" /> : <img src={item.screenshot.previewUrl} alt="" />}
                      <span><strong><b>{item.markerNumber}</b>{browserCommentPreviewTag(item)}</strong><small title={item.pageUrl}>{browserCommentPageLabel(item.pageUrl)}</small><p>{item.comment || t("composer.browserCommentNoText")}</p></span>
                      <IconButton label={t("composer.removeBrowserComment", { number: item.markerNumber })} disabled={submitting} onClick={() => {
                        if (submitting) return;
                        revokeAttachments([item.screenshot]);
                        replaceBrowserComments(removeBrowserCommentAndRepairChains(browserCommentsRef.current, item.id));
                      }}><X aria-hidden="true" /></IconButton>
                    </article>
                  ))}
                  <Button tone="ghost" disabled={submitting} onClick={() => {
                    if (submitting) return;
                    revokeBrowserCommentPreviews(browserCommentsRef.current);
                    replaceBrowserComments([]);
                  }}>{t("composer.clearBrowserComments")}</Button>
                </div>
              </details>
            )}
            {attachments.length > 0 && <ComposerAttachmentTray
              ownerKey={voiceOwnerKey}
              attachments={attachments}
              removeDisabled={submitting}
              documentPreviewEnabled={contactsDraft === undefined}
              t={t}
              onRemove={(attachment) => {
                if (submitting) return;
                if (attachment.previewUrl !== undefined) URL.revokeObjectURL(attachment.previewUrl);
                setAttachments((current) => current.filter((item) => item.id !== attachment.id));
              }}
              onSaveImageAnnotations={attachmentPolicy.images ? (attachment, strokes) => {
                if (!hydrated || submitting || voice.active) throw new Error(t("composer.inputUnavailable"));
                const next = editImageAttachment(attachmentsRef.current, attachment, strokes);
                if (next === attachmentsRef.current) return;
                attachmentsRef.current = next;
                setAttachments(next);
              } : undefined}
            />}
            {attachmentError !== undefined && <p className="composer__error" role="alert"><AlertTriangle aria-hidden="true" />{attachmentError}</p>}
            {pairedReady && pairedNotice && <div role="status">
              {pairedLabels[pairedNotice.kind]}
              {pairedNotice.kind === "conflict" && <>
                <button type="button" onClick={() => pairedNotice.resolve("push")}>{pairedLabels.push}</button>
                <button type="button" onClick={() => pairedNotice.resolve("pull")}>{pairedLabels.pull}</button>
              </>}
            </div>}
            <div className="new-task-editor" data-prompt-preview-active={preview ? "true" : undefined}
              onKeyDownCapture={event => {
                if (!preview || ["Shift", "Meta", "Control", "Alt", "CapsLock"].includes(event.key)) return;
                event.preventDefault();
                event.stopPropagation();
                dismissPreview();
              }}>
              <ComposerRichTextEditor
                ref={richEditorRef}
                document={editorDocument}
                editable={hydrated && hydratedProfileScope === profileScope && !submitting && !voice.active}
                disabled={false}
                vim={{ scope: profileScope, suspended: palette !== undefined, label: mode => t(`vim.${mode}`) }}
                placeholder={t("composer.placeholder")}
                onDocumentChange={updateDocument}
                onKeyDown={handleEditorKeyDown}
                onClipboardFiles={addFiles}
                pastedTextLabel={(lines) => t("composer.pastedTextChip", { lines })}
                onPastedTextOpen={setPastedTextTarget}
                workingDirectory={usableWorkspace?.serverPath}
                knownWorkspacePaths={knownWorkspacePaths}
                directoryPaste={directoryPaste}
                routeController={controller}
                resolveRouteReference={(target) => resolveComposerRouteReferenceFromRuntime(() => controllerRef.current, target, t("session.unnamed"))}
              />
              {preview && <NewTaskPromptPreview text={preview} />}
            </div>
            {voice.draftError !== undefined && <p className="composer__error" role="alert">{voice.draftError}</p>}
            {voice.update?.state === "done" && voice.speakerNotice && <small role="status">{voice.speakerNotice}</small>}
            <ModelSourceNotice key={JSON.stringify([profileScope, selectionKey, modelKey])} controller={controller} backend={backend} selection={modelSelection} model={selectedModel} t={t} />
            {voice.update !== undefined && voice.update.state !== "done" && voice.update.state !== "cancelled" && voice.update.state !== "idle" && <VoiceInputOverlay
              state={voice.phase ?? voice.update.state}
              transcript={voice.update.session?.result?.text ?? voice.update.session?.draft?.text ?? ""}
              error={voice.error}
              speakerNotice={voice.speakerNotice}
              stallWarning={voice.update.session?.stallWarning === true}
              canUseTranscript={voice.update.session?.result !== undefined && (voice.update.session.failure?.transcriptKept === true || voice.update.session.result.salvaged)}
              onStop={() => { void voice.finish(); }}
              onCancel={voice.cancel}
              onRetry={voice.start}
              onRetryAudio={voice.retryAudio}
              onUseTranscript={voice.useTranscript}
              t={t}
            />}
            <div className="composer__toolbar new-task-composer__toolbar">
              <div className="composer__tools">
                <input ref={fileInputRef} className="sr-only" type="file" multiple disabled={submitting} accept={attachmentPolicy.images && !attachmentPolicy.files ? "image/*" : undefined} onChange={(event) => consumeAttachmentPicker(event.currentTarget)} />
                {canUseAddMenu && <div className="palette-anchor">
                  <ComposerAddMenu
                    open={paletteInAddMenu}
                    onOpenChange={(next) => {
                      if (next) {
                        typedPaletteTriggerRef.current = undefined;
                        suppressedCommandFromRef.current = undefined;
                        replaceCommandActivation(undefined);
                        setPalette("add");
                      } else if (paletteInAddMenu) {
                        closePalette(false);
                      }
                    }}
                    label={t("common.add")}
                    panelLabel={palette === "mention" ? t("composer.mention") : palette === "commands" ? t("composer.commands") : t("common.add")}
                    closeLabel={t("common.close")}
                    disabled={submitting}
                    disabledReason={submitting ? t("common.working") : undefined}
                    count={extraDirectoryIds.length}
                  >
                    {palette === "add" && <><div className="composer-add-menu__actions" role="menu">
                      {goalCommandSupported && <button className="composer-add-menu__action" type="button" role="menuitem" onClick={openObjectiveDialog}><TargetIcon aria-hidden="true" /><span><strong>{t("objective.newAction")}</strong><small>{t("objective.dialogDescription")}</small></span></button>}
                      {startCapture && <button className="composer-add-menu__action" type="button" role="menuitem" onClick={() => void startCapture()}>
                        <ScanLine aria-hidden="true" /><span><strong>{t("settings.shortcuts.items.capture-region.label")}</strong><small>{t("composer.captureHere")}</small></span>
                      </button>}
                      {(attachmentPolicy.images || attachmentPolicy.files) && <button className="composer-add-menu__action" type="button" role="menuitem" onClick={() => openAttachmentPicker()}><Paperclip aria-hidden="true" /><span><strong>{t("composer.attach")}</strong><small>{t("composer.attachments")}</small></span></button>}
                      {canMention && <button className="composer-add-menu__action" type="button" role="menuitem" onClick={() => {
                        if (mentionPolicy.directories) {
                          openInlineMentionPalette();
                          return;
                        }
                        typedPaletteTriggerRef.current = undefined;
                        suppressedCommandFromRef.current = undefined;
                        replaceCommandActivation(undefined);
                        setPalette("mention");
                      }}><AtSign aria-hidden="true" /><span><strong>{t("composer.mention")}</strong><small>{t("composer.mentionCount", { count: mentionItemCount })}</small></span></button>}
                      {commandItems.length > 0 && <button className="composer-add-menu__action" type="button" role="menuitem" onClick={() => { typedPaletteTriggerRef.current = undefined; suppressedCommandFromRef.current = undefined; replaceCommandActivation(undefined); setPalette("commands"); }}><Sparkles aria-hidden="true" /><span><strong>{t("composer.commands")}</strong><small>{commandItems.length}</small></span></button>}
                    </div>
                    {canSelectExtraDirectories && selectableExtraDirectories.length > 0 && <fieldset className="composer-add-menu__directories">
                      <legend>{t("composer.extraDirectories")}</legend>
                      {selectableExtraDirectories.map((directory) => <label key={directory.id}><CheckboxControl disabled={submitting} checked={extraDirectoryIds.includes(directory.id)} onChange={(event) => setExtraDirectoryIds((current) => event.target.checked ? [...new Set([...current, directory.id])] : current.filter((id) => id !== directory.id))} /><span><strong>{directory.serverPath}</strong><small>{directory.access === "readWrite" ? t("projects.readWrite") : t("projects.readOnly")}</small></span></label>)}
                      <button className="composer-add-menu__directory-reset" type="button" disabled={submitting || extraDirectoryIds.length === 0} onClick={() => setExtraDirectoryIds([])}>{t("common.none")}</button>
                    </fieldset>}</>}
                    {palette === "mention" && mentionPolicy.directories && inlineMentionActivation !== undefined && paletteInAddMenu && <ComposerInlineMentionPanel
                      embedded
                      title={t("composer.mention")}
                      query={inlineMentionActivation.query}
                      state={inlineMentionProviderState}
                      results={inlineMentionResults}
                      activeIndex={inlineMentionActiveIndex}
                      labels={{ close: t("common.close"), loading: t("common.loading"), empty: t("composer.noMentions"), more: t("common.more"), retry: t("common.retry") }}
                      onActiveIndexChange={setInlineMentionActiveIndex}
                      onSelect={selectInlineMention}
                      onReference={(item) => selectInlineMention(item, true)}
                      referenceOptions={{
                        directory: true,
                        lineRange: mentionPolicy.lineRanges,
                        directoryLabel: t("composer.referenceDirectory"),
                        startLineLabel: t("composer.referenceStartLine"),
                        endLineLabel: t("composer.referenceEndLine"),
                        lineRangeLabel: t("composer.referenceLines")
                      }}
                      onClose={() => closeInlineMention(true, true)}
                      onRetry={() => setWorkspaceMentionReload((current) => current + 1)}
                    />}
                    {palette === "mention" && !mentionPolicy.directories && paletteInAddMenu && <NewTaskPalette
                      embedded
                      title={t("composer.mention")}
                      items={mentionItems}
                      empty={t("composer.noMentions")}
                      loading={matchingWorkspaceMentionIndex?.status === "loading"}
                      error={matchingWorkspaceMentionIndex?.status === "error" ? matchingWorkspaceMentionIndex.error : undefined}
                      truncated={matchingWorkspaceMentionIndex?.truncated === true}
                      t={t}
                      onSelect={insertPaletteItem}
                      onClose={() => closePalette(true)}
                      onRetry={() => setWorkspaceMentionReload((current) => current + 1)}
                    />}
                    {palette === "commands" && paletteInAddMenu && <NewTaskPalette embedded title={t("composer.commands")} items={commandItems} empty={t("composer.noCommands")} t={t} onSelect={insertPaletteItem} onClose={() => closePalette(true)} />}
                  </ComposerAddMenu>
                  {palette === "mention" && mentionPolicy.directories && inlineMentionActivation !== undefined && !paletteInAddMenu && <ComposerInlineMentionPanel
                    title={t("composer.mention")}
                    query={inlineMentionActivation.query}
                    state={inlineMentionProviderState}
                    results={inlineMentionResults}
                    activeIndex={inlineMentionActiveIndex}
                    labels={{ close: t("common.close"), loading: t("common.loading"), empty: t("composer.noMentions"), more: t("common.more"), retry: t("common.retry") }}
                    onActiveIndexChange={setInlineMentionActiveIndex}
                    onSelect={selectInlineMention}
                    onReference={(item) => selectInlineMention(item, true)}
                    referenceOptions={{
                      directory: true,
                      lineRange: mentionPolicy.lineRanges,
                      directoryLabel: t("composer.referenceDirectory"),
                      startLineLabel: t("composer.referenceStartLine"),
                      endLineLabel: t("composer.referenceEndLine"),
                      lineRangeLabel: t("composer.referenceLines")
                    }}
                    onClose={() => closeInlineMention(true, true)}
                    onRetry={() => setWorkspaceMentionReload((current) => current + 1)}
                  />}
                  {palette === "mention" && !mentionPolicy.directories && !paletteInAddMenu && <NewTaskPalette
                  title={t("composer.mention")}
                  items={mentionItems}
                  empty={t("composer.noMentions")}
                  loading={matchingWorkspaceMentionIndex?.status === "loading"}
                  error={matchingWorkspaceMentionIndex?.status === "error" ? matchingWorkspaceMentionIndex.error : undefined}
                  truncated={matchingWorkspaceMentionIndex?.truncated === true}
                  t={t}
                  onSelect={insertPaletteItem}
                  onClose={() => closePalette(true)}
                  onRetry={() => setWorkspaceMentionReload((current) => current + 1)}
                />}
                  {palette === "commands" && !paletteInAddMenu && <NewTaskPalette
                    title={t("composer.commands")}
                    items={commandItems}
                    empty={t("composer.noCommands")}
                    typedQuery={commandActivation?.query}
                    controlledActiveIndex={selectedCommandIndex}
                    onControlledActiveIndexChange={setCommandActiveIndex}
                    t={t}
                    onSelect={insertPaletteItem}
                    onClose={() => {
                      const active = commandActivationRef.current;
                      if (active !== undefined) suppressedCommandFromRef.current = active.from;
                      closePalette(true);
                    }}
                  />}
                </div>}
              </div>
              <div className="new-task-composer__controls">
                {voice.supported && <VoiceInputButton phase={voice.phase} held={heldVoice.held} sendTargetActive={heldVoice.sendTargetActive} startedAt={voice.startedAt} ownerWindow={voice.ownerWindow} enabled={hydrated && !submitting} buttonProps={heldVoice.buttonProps} t={t} />}
                {groupList?.config !== undefined && <select className="new-task-composer__select new-task-composer__select--model"
                  aria-label={t("modelGroups.title")} value={selectedGroupId === undefined ? "" : `group:${selectedGroupId}`} disabled={submitting}
                  onChange={event => {
                    const value = event.target.value;
                    if (value === "manage") { window.location.hash = "#/settings/providers"; return; }
                    setTaskModelGroupId(value.startsWith("group:") ? value.slice(6) : undefined);
                  }}>
                  <option value="">{t("modelGroups.exact")}</option>
                  {selectedGroupId && !targetModelGroup && <option value={`group:${selectedGroupId}`}>{groupPreview?.groupName || selectedGroupId}</option>}
                  {selectableGroups?.map(group => <option key={group.groupId} value={`group:${group.groupId}`}>
                    {[group.name, quotaLabels.get(group.groupId)].filter(Boolean).join(" · ")}</option>)}
                  <option value="manage">{t("modelGroups.manage")}</option>
                </select>}
                {execution.modelSwitchSupported && <ModelPicker
                  className="new-task-composer__select--model"
                  models={unifiedModels}
                  ownerId={pickerOwnerId}
                  favoriteSettings={snapshot.settings.modelFavorites}
                  taskGroups={selectableGroups && groupRevision !== undefined && snapshot.settings.modelFavorites.modelGroupIds
                    ? { choices: selectableGroups.map(group => ({ id: group.groupId, name: group.name, quotaLabel: quotaLabels.get(group.groupId) })), revision: groupRevision,
                        selectedId: selectedGroupId, select: async id => { setTaskModelGroupId(id); } }
                    : undefined}
                  providerOrder={snapshot.settings.providerOrder?.keys}
                  onMutateFavorite={controller.updateModelFavorites}
                  value={draftModelHydrating || modelSelection === undefined ? undefined : {
                    ...modelSelection,
                    ...(effort.length === 0 ? {} : { effort }),
                    fastMode
                  }}
                  allowDefault
                  defaultLabel={draftModelHydrating ? t("common.loading") : t("settings.backendNativeDefault")}
                  seedDefault={draftModelHydrating ? undefined : pickerDefaultSelection}
                  disabled={submitting || draftModelHydrating}
                  disabledReason={submitting ? t("common.working") : draftModelHydrating ? t("common.loading") : undefined}
                  useMorphPopover
                  onSelectionFocus={() => richEditorRef.current?.focus("end")}
                  effortEnabled
                  fastEnabled
                  t={t}
                  onOpen={() => backend === undefined ? undefined : controller.refreshProviderModels(backend.id, undefined, true).then(() => undefined, () => undefined)}
                  onConnectSource={(destination = "#/settings/providers") => { window.location.hash = destination; }}
                  onSelect={async (modelChoice) => {
                    if (modelChoice === undefined) {
                      setTaskModelGroupId(undefined);
                      setModelKey("");
                      setEffort("");
                      setFastMode(false);
                      return;
                    }
                    const nextBackend = eligibleDialogueBackends.find(candidate => candidate.id === modelChoice.backendId);
                    const nextOptions = resolveNewSessionExecutionOptions(nextBackend, snapshot.models, modelKeyFor(modelChoice.providerId, modelChoice.modelId));
                    const nextModel = nextOptions.selectedModel;
                    if (!nextBackend || !nextModel?.available) throw new Error("The model source is no longer available.");
                    const profile = controller.state.activeProfile;
                    const sourceScope = modelSelectionScopeRef.current;
                    const sourceGeneration = controller.state.connectionGeneration;
                    const assertModelOwner = (): void => {
                      const current = controllerRef.current.state;
                      if (!mountedRef.current || modelSelectionScopeRef.current !== sourceScope
                        || current.activeProfile?.id !== profile?.id || current.activeProfile?.serverId !== profile?.serverId
                        || current.activeProfile?.deviceId !== profile?.deviceId || current.connectionGeneration !== sourceGeneration
                        || current.connectionState !== "connected" || current.route.kind !== "newSession"
                        || selected && !current.snapshot.targets.some(row => row.id === selected.id && row.revision === selected.revision && !row.archived)) {
                        throw new Error("The model source owner or project changed.");
                      }
                    };
                    let nextSelection = selection;
                    if (nextBackend.id !== backend?.id) {
                      if (selection?.kind === "target") {
                        if (!selected || !workspace) throw new Error("The current project is unavailable. Reopen it before changing model sources.");
                        const targetId = await ensureNewSessionModelProject(controller, snapshot, selected, nextBackend.id, assertModelOwner);
                        assertModelOwner();
                        nextSelection = { kind: "target", targetId };
                      } else nextSelection = { kind: "dialogue", backendId: nextBackend.id };
                    }
                    setModelKey(modelKeyFor(nextModel.providerId, nextModel.modelId));
                    setTaskModelGroupId(undefined);
                    const nextEffort = nextOptions.effortSupported
                      ? modelChoice.effort !== undefined && nextModel.efforts.includes(modelChoice.effort)
                        ? modelChoice.effort : defaultModelEffort(nextModel) ?? "" : "";
                    const nextFast = resolveModelSpeed(nextModel, modelChoice.fastMode, nextOptions.fastModeSupported);
                    setEffort(nextEffort);
                    setFastMode(nextFast);
                    void writeBackAppDefaultModel(controllerRef.current, pickerOwnerId, { backendId: nextBackend.id, providerId: nextModel.providerId,
                      modelId: nextModel.modelId, effort: nextEffort, fastMode: nextFast }).then((result) => {
                      if (result.confirmed && result.current !== undefined) remoteAppDefaultRef.current = result.current;
                    });
                    if (nextSelection && newSessionSelectionValue(nextSelection) !== selectionKey) {
                      setSelection(nextSelection); setStartKind("fresh"); setNativeReference(""); setNativeSelectionWarning(undefined);
                    }
                  }}
                />}
                {execution.permissionSelectable ? <PermissionSelector value={permissionMode} modes={execution.permissionModes} disabled={submitting} disabledReason={submitting ? t("common.working") : undefined} onChange={selectPermissionMode} t={t} /> : <Pill tone="neutral"><Shield aria-hidden="true" />{permissionLabel(execution.permissionModes[0] ?? "ask", t)}</Pill>}
                {execution.planModeSupported && <button className={cx("new-task-composer__toggle", planMode && "is-active")} type="button" disabled={submitting} aria-pressed={planMode} onClick={() => setPlanMode((value) => !value)}><Sparkles aria-hidden="true" />{t("controls.plan")}</button>}
              </div>
              <IconButton buttonRef={bindVoiceSend} className={cx("send-button", heldVoice.sendTargetActive && "is-voice-target")} tooltipOpen={heldVoice.sendTargetActive ? true : undefined} label={voice.active ? t(heldVoice.sendTargetActive ? "voice.releaseToSend" : "voice.finishAndSend") : t(canQueueCreation ? "newTask.outbox.queue" : "composer.send")} disabled={voice.active ? !canFinishVoiceSend : !canSend} disabledReason={!canSend ? submitting ? t("common.working") : !hasInput ? t("composer.placeholder") : t("composer.inputUnavailable") : undefined} onClick={() => { if (voice.isActive()) finishVoiceAndSend(); else void submit(); }}><Send aria-hidden="true" /></IconButton>
            </div>
          </div>
          <div className="new-task-composer__meta"><span>{selection?.kind === "dialogue" ? t("newTask.dialogue") : selected?.workspaceName ?? t("session.noProjects")}</span><span role={groupPreview ? "status" : undefined}>
            {groupPreview === undefined ? backend?.name ?? "" : groupPreview.selected === undefined ? t("modelGroups.noSource")
              : groupPreview.quotaLimited ? t("modelGroups.previewLimited", { model: groupPreview.selected.modelName })
                : t("modelGroups.preview", { model: groupPreview.selected.modelName, provider: groupPreview.selected.providerName, computer: groupPreview.selected.computerName })}
          </span></div>
        </div>

        {externalImportConnection !== undefined && externalImportOwner !== undefined && contactsDraft === undefined
          && controller.externalSessionImport && <HomeEmptyImportCard key={externalImportConnection} ownerId={externalImportOwner}
            locale={controller.state.effectiveLocale} hasTasks={snapshot.sessions.some(task => !task.hidden)}
            getClient={controller.externalSessionImport} onOpenImport={(jobId) => {
              const exactHash = jobId === undefined ? "#/settings/import" : `#/settings/import?${new URLSearchParams({ job: jobId })}`;
              controller.navigate({ kind: "settings" }, { exactHash });
            }} />}
        <HomeSuggestionList
          t={t}
          extensionEntries={applicableExtensionSuggestions}
          locale={controller.state.effectiveLocale}
          hints={extensionSuggestions.hints}
          disabled={suggestionDisabled}
          onPreviewChange={setSuggestionPreview}
          onSelect={selectHomeSuggestion}
          onExtensionSelect={selectExtensionSuggestion}
        />
        <HomeUsageDashboard key={pickerOwnerId} controller={controller} ownerId={pickerOwnerId} locale={controller.state.effectiveLocale} t={t} />
      </section>
    </div>
    {conversionDialog && <ProjectConfigurationDialog candidates={conversionDialog.candidates} ownerDocument={conversionDialog.ownerDocument}
      onDecision={conversionDialog.decide} t={t} />}
    <Modal
      danger
      open={activeFullAccessConfirmation !== undefined}
      ownerDocument={activeFullAccessConfirmation?.ownerDocument}
      title={t("permission.full")}
      description={t("permission.fullHelp")}
      dialogRole="alertdialog"
      size="small"
      onClose={() => {
        if (activeFullAccessConfirmation !== undefined) retireFullAccessConfirmation(activeFullAccessConfirmation);
      }}
    >
      <div className="risk-confirmation">
        <div className="risk-confirmation__icon"><Shield aria-hidden="true" /></div>
        <p>{t("permission.fullHelp")}</p>
        <div className="modal__actions">
          <Button onClick={() => {
            if (activeFullAccessConfirmation !== undefined) retireFullAccessConfirmation(activeFullAccessConfirmation);
          }}>{t("common.cancel")}</Button>
          <Button tone="danger" onClick={() => {
            if (activeFullAccessConfirmation !== undefined) confirmFullAccess(activeFullAccessConfirmation);
          }}>{t("common.enable")} {t("permission.full")}</Button>
        </div>
      </div>
    </Modal>
    <ObjectiveDialog
      open={objectiveDialog !== undefined}
      defaults={snapshot.settings.objectiveDefaults}
      initialText={objectiveDialog?.initialText}
      ownerDocument={objectiveDialog?.ownerDocument}
      t={t}
      onClose={() => { if (!submittingRef.current) setObjectiveDialog(undefined); }}
      onSubmit={submitObjectiveDialog}
    />
    {personalDevelopmentLaunch !== undefined && personalDevelopmentSupported && <PersonalDevelopmentSettings controller={controller} snapshot={snapshot} t={t} launch={personalDevelopmentLaunch} />}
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
        requestAnimationFrame(() => richEditorRef.current?.focus());
      }}
      onClose={() => {
        setPastedTextTarget(undefined);
        requestAnimationFrame(() => richEditorRef.current?.focus());
      }}
    />
  </main>;
}

function newTaskMentionsAllowed(
  mentions: readonly ComposerMentionDraft[],
  policy: ReturnType<typeof resolveComposerMentionPolicy>,
  workspaceId: string | undefined
): boolean {
  return composerMentionsAllowed(mentions, policy, []) && mentions.every((mention) =>
    mention.kind !== "workspace" || workspaceId !== undefined && mention.workspaceId === workspaceId);
}

function NewTaskPromptPreview({ text }: { readonly text: string }): JSX.Element {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    const measure = () => {
      const line = Number.parseFloat(getComputedStyle(element).lineHeight);
      if (line > 0) element.style.setProperty("--preview-lines", String(Math.max(1, Math.floor(element.getBoundingClientRect().height / line))));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return <div ref={box} className="new-task-editor__preview" aria-hidden="true"><span>{text}</span></div>;
}

function NewTaskPalette({ title, items, empty, loading = false, error, truncated = false, typedQuery, controlledActiveIndex, onControlledActiveIndexChange, t, onSelect, onClose, onRetry, embedded = false }: {
  readonly title: string;
  readonly items: readonly ComposerPaletteItem[];
  readonly empty: string;
  readonly loading?: boolean;
  readonly error?: string;
  readonly truncated?: boolean;
  readonly typedQuery?: string;
  readonly controlledActiveIndex?: number;
  readonly onControlledActiveIndexChange?: (index: number) => void;
  readonly t: Translator;
  readonly onSelect: (item: ComposerPaletteItem) => void;
  readonly onClose: () => void;
  readonly onRetry?: () => void;
  readonly embedded?: boolean;
}): JSX.Element {
  const [localQuery, setLocalQuery] = useState("");
  const [localActiveIndex, setLocalActiveIndex] = useState(0);
  const query = typedQuery ?? localQuery;
  const activeIndex = controlledActiveIndex ?? localActiveIndex;
  const rootRef = useRef<HTMLDivElement>(null);
  const updateActiveIndex = (index: number): void => {
    if (controlledActiveIndex === undefined) setLocalActiveIndex(index);
    else onControlledActiveIndexChange?.(index);
  };
  const listId = useId();
  const visible = filterComposerPaletteItems(items, query);
  const selectedIndex = visible.length > 0 ? Math.min(activeIndex, visible.length - 1) : 0;
  const activeOptionId = visible.length > 0 ? `${listId}-option-${selectedIndex}` : undefined;
  useEffect(() => {
    if (visible.length === 0 && activeIndex !== 0) updateActiveIndex(0);
    else if (activeIndex >= visible.length && visible.length > 0) updateActiveIndex(visible.length - 1);
  }, [activeIndex, visible.length]);
  useEffect(() => { if (activeOptionId !== undefined) rootRef.current?.ownerDocument.getElementById(activeOptionId)?.scrollIntoView?.({ block: "nearest" }); }, [activeOptionId]);
  return <div ref={rootRef} className={cx("composer-palette", embedded && "composer-palette--embedded")} role={embedded ? "group" : "dialog"} aria-label={title}>
    {!embedded && <header><strong>{title}</strong><IconButton label={t("common.close")} onClick={onClose}><X aria-hidden="true" /></IconButton></header>}
    {typedQuery === undefined && <input autoFocus type="search" role="combobox" aria-autocomplete="list" aria-controls={listId} aria-expanded="true" aria-activedescendant={activeOptionId} value={query} onChange={(event) => { setLocalQuery(event.target.value); updateActiveIndex(0); }} onKeyDown={(event) => {
      if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || (event.key === "Tab" && event.shiftKey)) return;
      const intent = resolveComposerPaletteKey(event.key, selectedIndex, visible.length);
      if (intent === null) return;
      event.preventDefault();
      if (intent.kind === "close") onClose();
      else if (intent.kind === "move") updateActiveIndex(intent.index);
      else {
        const selectedItem = visible[intent.index];
        if (selectedItem !== undefined) onSelect(selectedItem);
      }
    }} placeholder={t("common.filter")} aria-label={`${t("common.filter")} ${title}`} />}
    <div id={listId} className="composer-palette__list" role="listbox">
      {visible.map((item, index) => <button id={`${listId}-option-${index}`} type="button" role="option" aria-selected={index === selectedIndex} tabIndex={-1} key={item.id} onMouseMove={() => updateActiveIndex(index)} onClick={() => onSelect(item)}><span>{item.label}</span><small>{item.meta}</small></button>)}
      {visible.length === 0 && !loading && error === undefined && <p>{empty}</p>}
    </div>
    {loading && <p role="status">{t("common.loading")}</p>}
    {error !== undefined && <p role="alert">{error}{onRetry === undefined ? null : <button type="button" onClick={onRetry}>{t("common.retry")}</button>}</p>}
    {truncated && <p role="status">{t("common.more")}</p>}
  </div>;
}

function modelKeyFor(providerId: string, modelId: string): string {
  return `${providerId}\u0000${modelId}`;
}

function modelSelectionFor(backendId: string, modelKey: string): ModelSourceSelection | undefined {
  if (modelKey.length === 0) return undefined;
  const separator = modelKey.indexOf("\u0000");
  return { backendId, providerId: modelKey.slice(0, separator), modelId: modelKey.slice(separator + 1) };
}

function worktreeEligibilityMessage(
  value: Exclude<WorktreeEligibilityView, "eligible">
): "worktree.ineligible.notGitRepository" | "worktree.ineligible.alreadyLinked" | "worktree.ineligible.gitNotFound" | "worktree.ineligible.unsafe" | "worktree.ineligible.unavailable" {
  if (value === "notGitRepository") return "worktree.ineligible.notGitRepository";
  if (value === "alreadyLinked") return "worktree.ineligible.alreadyLinked";
  if (value === "gitNotFound") return "worktree.ineligible.gitNotFound";
  if (value === "unsafe") return "worktree.ineligible.unsafe";
  return "worktree.ineligible.unavailable";
}

function revokeAttachments(attachments: readonly AttachmentDraft[]): void {
  for (const attachment of attachments) if (attachment.previewUrl !== undefined) URL.revokeObjectURL(attachment.previewUrl);
}

function withAttachmentPreview(attachment: AttachmentDraft): AttachmentDraft {
  return attachment.kind === "image" ? { ...attachment, previewUrl: URL.createObjectURL(attachment.file) } : attachment;
}

function worktreeEligibilityConfirmsPlainTask(value: WorktreeEligibilityView): boolean {
  return value === "notGitRepository" || value === "alreadyLinked" || value === "gitNotFound";
}

function withBrowserCommentPreview(item: BrowserCommentDraftItem): BrowserCommentDraftItem {
  return { ...item, screenshot: withAttachmentPreview(item.screenshot) };
}

function revokeBrowserCommentPreviews(items: readonly BrowserCommentDraftItem[]): void {
  revokeAttachments(items.map((item) => item.screenshot));
}

function browserCommentPageLabel(value: string): string {
  try {
    return new URL(value).host || value;
  } catch {
    return value;
  }
}

function draftAttachmentsAllowed(
  attachments: readonly AttachmentDraft[],
  policy: { readonly images: boolean; readonly files: boolean; readonly maximumItems?: number; readonly maximumBytes?: number }
): boolean {
  if (policy.maximumItems !== undefined && attachments.length > policy.maximumItems) return false;
  return attachments.every((attachment) => {
    if (policy.maximumBytes !== undefined && attachment.file.size > policy.maximumBytes) return false;
    return attachment.kind === "image" ? policy.images : policy.files;
  });
}

function enqueueNewSessionDraftSave(
  chainRef: { current: Promise<void> },
  controllerRef: { current: AppController },
  draft: NewSessionLocalDraft,
  paired?: PairedNewDraftOrigin
): Promise<void> {
  const operation = paired ? controllerRef.current.saveNewSessionDraft(draft, paired) : controllerRef.current.saveNewSessionDraft(draft);
  chainRef.current = operation.catch(() => undefined);
  return operation;
}

function workspaceEntryPaths(entries: readonly WorkspaceEntryView[]): readonly string[] {
  return entries.flatMap((entry) => [entry.path, ...workspaceEntryPaths(entry.children ?? [])]);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : "Could not save the new-task draft.";
}
