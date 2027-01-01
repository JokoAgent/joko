import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactElement, type ReactNode, type RefObject } from "react";
import {
  AccessibilityInfo, ActivityIndicator, Alert, Animated, Appearance, BackHandler, FlatList, Keyboard, Linking, Modal, PanResponder, Platform,
  Image, Pressable, ScrollView, SectionList, StyleSheet, Text, TextInput, findNodeHandle, useColorScheme,
  useWindowDimensions, View, type FlatListProps, type NativeScrollEvent
} from "react-native";
import { AppState } from "./mobile-app-state";
import { resolveSparseProfile, pairedTaskMessageLabel, taskMessageSourceLabel, readTaskMessageSource, readNetworkMessageLink } from "@joko/contracts";
import { SafeAreaProvider, SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { MobileAdaptiveWindowProvider, useMobileAdaptiveWindow } from "./MobileAdaptiveWindow";
import { MobileNavigationFrame } from "./MobileNavigationFrame";
import { MobilePartnerVoiceSurface, useMobilePartnerVoice } from "./MobilePartnerVoiceSurface";
import { mobilePartnerVoiceCopy } from "./mobile-partner-voice-copy";
import { MobileTaskHeaderButtons } from "./MobileTaskHeaderChrome";
import { MobileInboxClear } from "./mobile-inbox-clear";
import { MobileReorderHandle } from "./MobileReorderHandle";
import { MobileTaskActivityProvider, MobileTaskActivityBanner, useMobileActiveCollaborationLeads, useMobileTaskActivityView } from "./MobileTaskActivity";
import { useMobileTaskShortcuts } from "./use-mobile-task-shortcuts";
import { MobileMinimizedShortcutBar, MobileTaskShortcutPreview } from "./MobileTaskShortcutPreview";
import { mobileLiveScreenKey, useMobileExtensionLiveScreens } from "./mobile-extension-live-screens";
import { MobileExtensionLiveScreen } from "./MobileExtensionLiveScreen";
import { useMobileTaskHeaderRole } from "./use-mobile-task-header-role";
import { mobileTaskHeaderNotice, mobileWorkerSourceLabel } from "./mobile-task-header-notice";
import { taskActionFeedback } from "./mobile-action-feedback";
import { archiveMobileSession } from "./mobile-session-archive";
import { mobileSideChatCopy } from "./mobile-side-chat";
import { mobileTaskControlsRegion } from "./mobile-task-controls-region";
import { useMobileHomeSurfaces } from "./mobile-home-surfaces";
import { ShortcutsBridge } from "./shortcuts/ShortcutsBridge";
import type { ShortcutForegroundAction } from "./shortcuts/native";
import type { ShortcutLaunchComposerRequest } from "./shortcuts/shortcut-execution";
import { isJokoShortcutUrl, parseShortcutDeepLink } from "./shortcuts/shortcut-intent";
import { SvgXml } from "react-native-svg";
import { StatusBar } from "expo-status-bar";
import Constants from "expo-constants";
import { randomUUID } from "expo-crypto";
import * as Clipboard from "expo-clipboard";
import { create } from "@bufbuild/protobuf";
import {
  CapabilitySupport, ConnectionState, DeviceKind, DevicePresenceState, FileKind, InteractionState, ModelSourceKind, QueueItemState, QueueSourceKind, QueueTextEditSpliceSchema, RuntimeCommandInputMode, SessionState, TargetState, WorkspaceKind, capabilityNames, isDrawioFilePath, parseConversationSearchQuery, partnerResumeMessages, queueQuotaRetryAt, queueWorkdirMissing,
  partnerSessionTaskMessages, partnerSessionTaskReceiptLabel,
  type QueueItem, type QueueTextEditSplice, type Session
} from "@joko/contracts";
import type { PartnerLearningSettingsDestination } from "@joko/contracts";
import { taskBackendIds, taskCreatorKey, toggleTaskBackend, toggleTaskCreator, toggleTaskPlugin } from "@joko/contracts";
import { isWorkerHistory, inboxCompletionView, inboxCompletionTime, localizeWorktreeRestoreMessage, parseLocalTaskSnoozeTime, taskSnoozeChoices, taskSnoozeDeadline, type PartnerGlanceRow, type TaskSnoozeChoice } from "@joko/contracts";
import { sessionHandoffDetails, sessionHandoffMessages as handoffMessages, sessionHandoffMetricsLabel, sessionImportBoundaryCopy, type RuntimeHandoffInspection } from "@joko/contracts";
import { MobilePartnerLearningFooter } from "./MobilePartnerLearningFooter";
import { MobileSharedConnectionScreen } from "./MobileSharedConnectionScreen";
import { mobileEntrySupported, mobileEntryIrohMode } from './mobile-entry-capabilities';
import { MobileLinkspanHost } from './MobileLinkspanHost';
import { MobileFileTextPreview, type MobileFileTextView } from "./MobileFileTextPreview";
import { useMobileFileTextActions } from "./use-mobile-file-text-actions";
import { MobileFilesPreviewPager } from "./MobileFilesPreviewPager";
import { mobileFilesPreviewCanSwipe, type MobileFilesPreviewPager as FilesPreviewPager } from "./mobile-files-preview-pager";
import { MobileTimelineImage } from "./MobileTimelineImage";
import { MobileUploadLeaveDecision } from "./mobile-upload-leave-decision";
import { MobileUserMessageContent } from "./MobileUserMessageContent";
import { normalizeMobileReplyQuote } from './mobile-composer-document';
import { MobilePendingNewTaskConversation } from "./MobilePendingNewTaskConversation";
import { MobileMessageRunFacts } from "./MobileMessageRunFacts";
import { MobileMcpAppCard } from "./MobileMcpAppCard";
import { MobileExtensionCard, MobileExtensionCardsProvider } from "./MobileExtensionCard";
import { MobileExtensionMailReaderProvider } from "./MobileExtensionMailReader";
import { MobileMcpAppViewsProvider } from "./MobileMcpAppViews";
import { MobileImageGalleryPresenter } from "./mobile-image-gallery-presentation";
import { MobileNativeIntentNotice } from "./MobileNativeIntentNotice";
import {
  MobileClient,
  type MobileQueueEditLease,
  type MobileTaskReadingPosition,
  type SavedMobileConnection
} from "./mobile-client";
import {
  MobileNativeIntentDelivery,
  MobileExternalIntentFence,
  buildMobileMessageDeepLink,
  buildMobileTaskDeepLink,
  mobileCardTaskLink,
  executeMobileNativeIntent,
  isMobileIncomingShareUrl,
  installMobileNativeIntentLinking,
  mobileConnectionStageRequired,
  mobileNativeIntentMessageMatches,
  parseMobileNativeIntent,
  projectMobileHomeSearchMessageFocus, projectMobileNativeIntentSnapshot,
  type MobileNativeIntentMessageFocus,
  type MobileNativeIntentRecovery
} from "./mobile-native-intent";
import {
  MobileCopyLinkWriter,
  claimMobileCopyLinkAuthority,
  mobileCopyLinkAuthorityMatches,
  mobileMessageLinkAvailable
} from "./mobile-copy-link";
import {
  mobileConnectionAppIcon,
  mobileLoadingIllustration,
} from "./connection-artwork";
import { MOBILE_FILE_SHARE_MAXIMUM_BYTES, mobileNetwork } from "./network";
import { draftLabels, inheritedCheckoutMode, followPairedDraft, prepareNewComposerClear, type DraftNotice } from "@joko/connection-transport";
import { sha256 as pairedSha256 } from "@noble/hashes/sha2.js";
import { bytesToHex as pairedHex } from "@noble/hashes/utils.js";
import { decodeMobileDraft, encodeMobileDraft, finishMobileDraftInstall, waitForMobileDraftInstall } from "./paired-composer-draft";
import { mobileDeviceNameSource } from "./mobile-device-name";
import { mobileDiscovery } from "./native-lan-discovery";
import {
  mobileAttachmentCamera,
  mobileAttachmentFiles,
  mobilePhotoLibrary,
  mobileComposerDrafts,
  mobileInteractionDrafts,
  mobileNewTaskDrafts,
  mobileOfflineCache,
  mobileReadOnlyDictionaryCache,
  mobileDiagnostics,
  mobileLocalePreferences,
  mobilePushDeviceStore,
  mobileStorage,
  mobilePlainStorage,
  mobilePartnerCreationReceipts,
  mobilePartnerDeletionReceipts,
  mobilePartnerRestartReceipts,
  mobileThemePreferences,
  mobileReplyQuotePreferences,
  mobileFilesPreferences,
  mobileVoicePreferences,
  mobileUpdates
} from "./storage";
import { loadNetworkNotice, reconcileNetworkNotices, type MobileNetworkNotice } from "./mobile-network-alerts";
import nativeNotifications, { presentedGroupNotifications, prepareAndroidTaskNotificationChannel } from "./native-notifications";
import { mobilePushMessages } from "./mobile-push-messages";
import { useMobileHomeViewPreference } from "./mobile-home-view-preference";
import { androidNotificationConnection } from "./android-notification-connection";
import { MobilePushController } from "./mobile-push-controller";
import {
  MobileAppLifecycleCoordinator,
  mobileNetworkPathChanged,
  type MobileNetworkPath
} from "./mobile-app-lifecycle";
import {
  createMobilePushRegistrationId,
  createMobilePushRevocationSecret,
  mobilePushTokenDigest
} from "./mobile-push-crypto";
import {
  mobileComposerDraftIdentityKey,
  type MobileComposerDraftIdentity,
  type MobileComposerDraftSnapshot
} from "./composer-draft-store";
import {
  editableMobileNewTaskDraft,
  type MobileNewTaskDraftSnapshot,
  type MobileNewTaskEditableDraft
} from "./new-task-draft-store";
import {
  emptyMobileComposerDraft,
  isLongMobileComposerPaste,
  insertMobileArtifactMention,
  insertMobileStructuredClipboardText,
  insertMobileResourceMention,
  insertMobileSessionMention,
  insertMobileWorkspaceMention,
  mobileComposerNativeInputMaximumCharacters,
  mobileComposerDraftsEqual,
  mobileInputSummary,
  plainTextMobileComposerDraft,
  removeMobileComposerAtom,
  removeMobileComposerMention,
  updateMobilePastedTextAtom,
  type MobileComposerAtom,
  type MobileComposerDraft,
  type MobileComposerSelection,
  type MobileWorkspaceLineRange
} from "./mobile-composer-document";
import { mobileComposerRichAtomLabel } from "./mobile-composer-rich-document";
import { enrichMobileComposerRouteReferences } from "./mobile-composer-route-enrichment";
import { findMobileComposerWorkspacePathCandidates } from "./mobile-composer-route-links";
import {
  appendMobileComposerAttachments,
  formatMobileAttachmentBytes,
  removeMobileComposerAttachment,
  type MobileAttachmentControls,
  type MobileAttachmentPolicy,
  type MobileComposerAttachment
} from "./mobile-attachments";
import { mobileCameraCaptureSupported } from "./mobile-attachment-camera";
import { observeMobileAttachmentAuthority, waitForMobileAttachmentAuthority } from "./mobile-attachment-authority";
import {
  canBrowseMobilePhotoLibraryDirectly,
  mobilePhotoLibrarySupported,
  type MobilePhotoLibraryAsset
} from "./mobile-photo-library";
import { MobilePhotoLibrarySheet } from "./MobilePhotoLibrarySheet";
import {
  accessibleComposerHeight,
  buildComposerResizeGestureConfig,
  composerAutomaticMaximumHeight,
  composerMinimumInputHeight,
  computeComposerResizeBounds,
  resizeComposerHeight,
  resolveComposerHeight,
  settleComposerHeight,
  shouldDismissComposerKeyboard
} from "./composer-layout";
import { MobileKeyboardAvoidingView, useMobileKeyboardState } from "./MobileKeyboardAvoidingView";
import { usesBottomMobileSearch } from "./keyboard-layout";
import { mobileCodexReconnect, timelineRows, type TimelineRow } from "./timeline";
import { mobileAttentionKey, mobileInboxRead, mobileSessionAttention, mobileViewedSessionAttention, type MobileSessionAttention } from "./mobile-session-attention";
import { MobileThinkingCard } from "./MobileThinkingCard";
import { MobileWorkGroupCard } from "./MobileWorkGroupCard";
import { MobilePlanCard } from "./MobilePlanCard";
import { MobileAudioMetadataCard } from "./MobileAudioMetadataCard";
import { useMobileAudioArtwork } from "./use-mobile-audio-artwork";
import { projectMobileInlinePlans } from "./mobile-plan-projection";
import { mobilePlanMessage } from "./mobile-plan-messages";
import { isWorkGroup, mobilePiWorkThinkingPreview, mobileWorkContains, mobileWorkExpansionKeys, mobileWorkItems, type MobileWorkItem } from "./mobile-work-projection";
import { MobileMessageFocus } from "./mobile-message-focus";
import { useMobileHistoryViewport } from "./use-mobile-history-viewport";
import { mobileReplyOverflows, mobileTailReply, replyTopInset, type MobileReplyFollow } from "./mobile-reply-follow";
import { mobileExpandedBlockStore } from "./mobile-expanded-block-memory";
import { MobileToolCallCard } from "./MobileToolCallCard";
import { MobileDelegatedTaskCard } from "./MobileDelegatedTaskCard";
import { mobileDelegatedTimelineAffinity, projectMobileDelegated, type MobileDelegatedEntry } from "./mobile-delegated";
import { useMobileDelegatedTasks } from "./mobile-delegated-reader";
import { mobileDelegatedTaskMessage } from "./mobile-delegated-task-messages";
import {
  appendMobileOptimisticUserRow,
  markMobileOptimisticUserRowSubmitted,
  mobileOptimisticActiveOperationIds,
  projectMobileOptimisticUserRows,
  reconcileMobileOptimisticUserRows,
  retireMobileOptimisticUserRow,
  updateMobileOptimisticUserRow,
  type MobileOptimisticUserRow
} from "./mobile-optimistic-user-row";
import { projectMobilePendingOutboxRows, type MobilePendingSendProgress } from "./mobile-pending-send";
import { sameMobileTaskOutboxAttempt, type MobileTaskOutboxRecord } from "./mobile-task-outbox";
import { MobilePendingSendBubble } from "./MobilePendingSendBubble";
import { confirmMobileProviderRebalance } from "./mobile-provider-rebalance-confirmation";
import type { MobileTimelineArtifact } from "./mobile-timeline-artifacts";
import { MobileDrawer, useReducedMotion } from "./MobileDrawer";
import { MobileActionSheet } from "./MobileActionSheet";
import { MobileTaskDerivationSheet } from "./MobileTaskDerivationSheet";
import { MobileTaskRenameSheet } from "./MobileTaskRenameSheet";
import { MobileMessageRewindSheet } from "./MobileMessageRewindSheet";
import { MobileSessionDerivationMarker } from "./MobileSessionDerivationMarker";
import { MobileTaskHeader, type MobileTaskHeaderAction } from "./MobileTaskHeader";
import { MobileTaskTagDots, MobileTaskTagsSheet, MobileTaskTagQuickChoices, mobileTaskTagColor, mobileTaskTagName } from "./MobileTaskTags";
import { MobileProjectArtwork } from "./MobileProjectIcon";
import { MobileProjectSettingsButton, MobileProjectSettingsSheet } from "./MobileProjectSettingsSheet";
import { useMobileProjectCreation } from "./MobileProjectCreationSheet";
import { MobileComposerAtomSheet } from "./MobileComposerAtomSheet";
import {
  MobileComposerRichInput,
  type MobileComposerRichImagePasteRequest,
  type MobileComposerRichImagePasteStartRequest,
  type MobileComposerRichInputHandle,
  type MobileComposerRichPasteRequest
} from "./MobileComposerRichInput";
import {
  MobileComposerImagePaste,
  commitMobileComposerImagePaste
} from "./mobile-composer-image-paste";
import { MobileRuntimeCommandPalette, type MobileRuntimeCommandPaletteStatus } from "./MobileRuntimeCommandPalette";
import { MobileCommandHelpSheet } from "./MobileCommandHelpSheet";
import {
  assertMobileAppCommandCandidate,
  filterMobileCommandPaletteCandidates,
  isMobileAppCommandCandidate,
  mergeMobileCommandPaletteCandidates,
  mobileAppCommandCandidates,
  mobileAppCommandIntent,
  parseMobileAppCommand,
  type MobileCommandPaletteCandidate
} from "./mobile-app-commands";
import {
  MobileRuntimeCommandCatalogCache,
  assertMobileRuntimeCommandCandidate,
  detectMobileRuntimeCommandActivation,
  replaceMobileRuntimeCommandRun,
  replaceMobileRuntimeResourceCommandRun,
  resolveMobileRuntimeCommandPaletteKey,
  type MobileRuntimeCommandActivation,
  type MobileRuntimeCommandCatalog
} from "./mobile-runtime-commands";
import type { MobileComposerCommandPaletteKey } from "./mobile-composer-rich-input-protocol";
import { MobileQuoteSelectionSheet } from "./MobileQuoteSelectionSheet";
import { mobileNativeMessageSelectionAvailable, type MobileMessageQuoteAction } from "./MobileSelectableMessageText";
import {
  captureMobileQuoteSelection,
  commitMobileQuoteSelection,
  type MobileQuoteSelectionLease
} from "./mobile-composer-quote";
import { MobileInteractionSheet } from "./MobileInteractionSheet";
import type { MobileInputHandoffWindow } from "./mobile-input-handoff";
import { MobileInputHandoffPanel } from "./MobileInputHandoffPanel";
import { MobilePhoneDiagnosticsCard } from "./MobilePhoneDiagnosticsCard";
import { MobileInputHandoffTasks } from "./MobileInputHandoffTasks";
import { MobileRuntimeControlsSheet } from "./MobileRuntimeControlsSheet";
import { MobileNewTaskModelSelector } from "./MobileNewTaskModelSelector";
import { useNewTaskGroupDisclosure } from "./MobileTaskModelGroupPicker";
import { MobilePluginGroupContinuation } from "./MobilePluginGroupContinuation";
import { MobileNewTaskWorktree } from "./MobileNewTaskWorktree";
import { mobileCheckoutRequiresDirectory } from "./mobile-checkout-reservation";
import type { MobileNativeSessionBrowser } from "./mobile-native-attach";
import { NativeSessionCandidateState, type NativeSessionCandidate } from "@joko/contracts";
import { MobileAccountUsageSummary } from "./MobileAccountUsageSummary";
import { mobileUsageProviderKey, mobileAccountResetControls } from "./mobile-account-usage";
import { useMobileAccountUsage } from "./use-mobile-account-usage";
import { MobileContextSheet } from "./MobileContextSheet";
import { MobileObjectiveSheet } from "./MobileObjectiveSheet";
import { MobileCollaborationSheet } from "./MobileCollaborationSheet";
import { mobileCollaborationCopy } from "./mobile-collaboration-messages";
import { MobileCollaborationMessageCard } from "./MobileCollaborationMessageCard";
import { formatMobileObjectiveTokens } from "./mobile-objective";
import { MobileNativeTreeSheet } from "./MobileNativeTreeSheet";
import { MobileSessionMentionSheet } from "./MobileSessionMentionSheet";
import type { MobileSessionMentionCandidate } from "./mobile-session-mentions";
import { MobileWorkspaceMentionSheet } from "./MobileWorkspaceMentionSheet";
import type { MobileWorkspaceMentionCandidate } from "./mobile-workspace-mentions";
import { MobileCatalogMentionSheet } from "./MobileCatalogMentionSheet";
import type { MobileCatalogMentionCandidate } from "./mobile-catalog-mentions";
import {
  mobileInteractionDraftIdentity,
  mobileInteractionDraftIdentityKey,
  type MobileInteractionDraftIdentity
} from "./interaction-draft-store";
import { mobileInteractionTitle, mobilePlanDecisionLabel } from "./mobile-interactions";
import { SwipeableSessionRow } from "./SwipeableSessionRow";
import { MobileMarkdownMessage } from "./MobileMarkdownMessage";
import { MobileMemoryReadsFooter, useMobileMemoryReads } from "./MobileMemoryReadsFooter";
import { MobileWorkerDispatchFooter, useMobileWorkerDispatches } from "./MobileWorkerDispatchFooter";
import { MobileConversationShareBar } from "./MobileConversationShareBar";
import { MobileConversationShareRenderer } from "./MobileConversationShareRenderer";
import { mobileMessageShareable } from "./mobile-conversation-share";
import { useMobileConversationShare } from "./use-mobile-conversation-share";
import { measureMobileWindowFrame, readMobileScreenshotVisibleMessages } from "./mobile-screenshot-selection";
import { useMobileScreenshotSelection } from "./use-mobile-screenshot-selection";
import { registeredProjectWorkspaces } from "./mobile-projects";
import {
  buildMobileHomeSections, buildMobileHomeNavigationLayout, createSwipeRowRegistry, mobileTaskFollowsActiveAutomation, mobileTaskInboxWakeAt, mobileTaskSnooze,
  DEFAULT_MOBILE_HOME_DISPLAY, MOBILE_HOME_ACTIVITY_FILTERS, MOBILE_HOME_PROJECT_PREVIEW_LIMIT, MOBILE_HOME_TASK_SORTS,
  mobileHomeDisplayForMode, mobileHomeFilterCount, resetMobileHomeFilters, withMobileHomeDisplayForMode,
  hasMobileHomeDisplayFilters, matchesMobileHomeSearchName, mergeMobileHomeProjectOrder, previewMobileHomeProject,
  type MobileHomeDisplayPreferences, type MobileHomeSearchMatch, type MobileHomeSearchSort, type MobileHomeSection, type MobileHomeSessionItem, type MobileHomeStatusFilter
} from "./home-navigation";
import { MobileTaskHomeNavigation, type MobileHomeNavigationIntent, type MobileHomeViewChange, type MobileHomeViewState,
  type MobileTaskHomeNavigationPorts } from "./mobile-task-home-navigation";
import { useMobileHomeProjectReorder } from "./use-mobile-home-project-reorder";
import { mobilePartnerRosterSourceKey } from "./mobile-partner-roster";
import {
  artifactTitle,
  isTextFilePreviewMetadata,
  workspaceBasename,
  workspaceSearchEntryRevision,
  type MobileFilePreview,
  type MobileFilesComposerInput,
  type MobileFileSearchResult,
  type MobileFilesComposerSource,
  type MobileFilesSearchMode
} from "./workspace-files";
import { buildMobileMessageActions, buildMobileMessageCopyText, captureMobileMessageReference, commitMobileMessageReference,
  createMobileSideChatMessageDraft, maximumMobileQueueTextEditSplices, mobileQueueTextSplice, queueItemText, retainedQueueRanges,
  type MobileMessageActionId, type MobileMessageReferenceLease } from "./task-actions";
import { useMobileVoiceInput, type MobileVoiceInputBinding } from "./use-mobile-voice-input";
import { emptyHoldToTalkDraft } from "./mobile-hold-to-talk";
import { observeHoldInterruptions } from "./mobile-hold-diagnostics";
import { mobileHandheld } from "./mobile-handheld";
import { mobileSpeakerMessage } from "./speaker-filter/messages";
import { useMobileVoicePermissionSettings } from "./use-mobile-voice-permission-settings";
import { MobileImageLightbox } from "./MobileImageLightbox";
import { MobileMediaPlayer } from "./MobileMediaPlayer";
import type { MobileMediaPlayerStatus } from "./mobile-media-player";
import { mobileMediaPreviewFiles } from "./mobile-media-preview";
import { MobilePdfViewer } from "./MobilePdfViewer";
import type { MobilePdfViewerStatus } from "./mobile-pdf-viewer";
import { mobilePdfPreviewFiles } from "./mobile-pdf-preview";
import { MobileModelViewer } from "./MobileModelViewer";
import type { MobileModelViewerStatus } from "./mobile-model-viewer";
import { mobileModelPreviewFiles, mobileModelPreviewKind } from "./mobile-model-preview";
import type { MobileBurnedImage, MobileComposerImageEditorSession } from "./mobile-composer-image-editor";
import type { MobileImageAnnotationStroke } from "./mobile-image-annotation";
import {
  mobileImageGalleryMediaType,
  type MobileImageGalleryDescriptor,
  type MobileImageGalleryNativeDecode,
  type MobileImageGalleryPageSummary
} from "./mobile-image-gallery";
import {
  mobileImageOutput,
  type MobileImageOutputAction,
  type MobileImageOutputRenderedImage,
  type MobileImageOutputSource
} from "./mobile-image-output";
import { mobileFileShare, type MobileFileShareProgress } from "./mobile-file-share";
import { mobileOfflineAgeLabel } from "./mobile-offline-cache";
import { MobileOfflineNotice } from "./MobileOfflineNotice";
import { MobileAutomationsScreen } from "./MobileAutomationsScreen";
import { MobilePartnersScreen } from "./MobilePartnersScreen";
import { networkShareDestinations, verifyNetworkShare, type NetworkShareDestination } from "./mobile-network-share";
import { MobilePartnerNetworkScreen } from "./MobilePartnerNetworkScreen";
import { MobilePartnerIdentityScreen } from "./MobilePartnerIdentityScreen";
import { MobilePartnerDirectoryScreen } from "./MobilePartnerDirectoryScreen";
import { MobileHomePartners, type MobileHomePartnerEntry } from "./MobileHomePartners";
import { useMobilePartnerIdentity, useMobilePartnerRead } from "./use-mobile-partner-read";
import { MobilePartnerAvatar, MobilePartnerAvatarProvider } from "./MobilePartnerAvatar";
import { MobilePartnerConversationRow } from "./MobilePartnerConversationRow";
import { MobilePartnerPrivateTrace } from "./MobilePartnerPrivateTrace";
import { useMobilePartnerPeers } from "./use-mobile-partner-peers";
import { MobilePartnerWorkingStatus } from "./MobilePartnerWorkingStatus";
import { mobilePartnerWorkingStatus } from "./mobile-partner-working";
import { mobilePartnerConversationRows, mobilePartnerTimeGroups, mobilePublicConversationInputs } from "./mobile-partner-presentation";
import { useMobileHiddenHistory } from "./use-mobile-hidden-history";
import { MobilePartnerProfileSheet } from "./MobilePartnerProfileSheet";
import { MobilePartnerGlancePreferences } from "./mobile-partner-glance-preferences";
import { MobilePartnerGlanceSheet } from "./MobilePartnerGlanceSheet";
import { MobilePartnerHomeSheet } from "./MobilePartnerHomeSheet";
import type { MobilePartnerProfileSnapshot, MobilePartnerProfileTransport } from "./mobile-partner-profile";
import { MobileConversationSearchSheet } from "./MobileConversationSearchSheet";
import type { MobileConversationSearchHit } from "./mobile-conversation-search";
import { MobilePartnerResourcesScreen } from "./MobilePartnerResourcesScreen";
import { MobileExtensionsScreen } from "./MobileExtensionsScreen";
import { useMobileExtensionTaskPages } from "./MobileExtensionTaskPages";
import { MobilePluginUiNotice } from "./MobilePluginUiNotice";
import { MobileFilesToolbar } from "./MobileFilesToolbar";
import { MobileFilesBrowser } from "./MobileFilesBrowser";
import { mobileFilesThumbnailCache } from "./mobile-files-thumbnail-cache";
import type { MobileFilesClipboardLease, MobileFilesClipboardResult } from "./mobile-files-clipboard";
import { filesClipboard } from "./mobile-files-native-clipboard";
import type { MobileFilesPreferences } from "./mobile-files-presentation";
import { MobileSettingsScreen, MobileWallpaperSettings, PiReleaseForComputer } from "./MobileSettingsScreen";
import { MobileDeviceTerminalScreen } from "./MobileDeviceTerminalScreen";
import { MobileAndroidUpdateSheet } from "./MobileAndroidUpdateSheet";
import { MobileTaskSharingScreen, mobileTaskSharingCopy, MobileSharedTaskEntries } from "./MobileTaskSharingScreen";
import { MobileTaskPullRequestStrip } from "./MobileTaskPullRequestStrip";
import { parseTaskShareInvitation, taskParticipantDisplayName } from "@joko/contracts";
import { parseDeviceLink, type DeviceAuthorizationReview } from '@joko/connection-transport/device-authorization';
import { MobileDeviceAuthorizationReview } from './MobileDeviceAuthorizationReview';
import { DevicePeerWakeStatus, QueueDeliveryMode } from "@joko/contracts";
import { useMobileDeviceWake } from "./mobile-device-wake";
import { MobileRemoteDesktopScreen, type MobileRemoteDesktopLifecycleHandler } from "./MobileRemoteDesktopScreen";
import { planMobileGroupLink, planMobileTaskLink, taskLocationAvailable, taskLocationSelected, type MobileTaskPath,
  type MobileConversationNavigation } from "./mobile-task-link-navigation";
import { MobileConversationLinksProvider } from "./MobileConversationLinks";
import { MobileTaskSettingsLink } from "./mobile-task-settings-link";
import { parseTaskSettingsLink } from "@joko/contracts";
import { mobileRemoteDesktopCopy, mobileRemoteDesktopSessionDeviceId } from "./remote-desktop-presentation";
import { MobileVoiceDictionaryReadOnlyController } from "./mobile-voice-dictionary-readonly-controller";
import { mobileReadOnlyDictionarySources } from "./mobile-voice-dictionary-readonly";
import { MobilePartnerRoster } from "./mobile-partner-roster";
import { MobilePartnerGroupRoster, type MobilePartnerGroupSelection } from "./mobile-partner-group-roster";
import {
  MobileForcedUpdateGate,
  MobileUpdatePrompt,
  type MobileUpdateActions
} from "./MobileUpdateSurface";
import { resolveMobileDarkTheme } from "./mobile-theme-preference";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import { mobileMessage } from "./mobile-messages";
import {
  commitMobileIncomingShare,
  mobileIncomingShare,
  mobileIncomingShareClaimMatches,
  mobileIncomingShareProfileRetired,
  mobilePartnerGroupDraftSessionId,
  mobilePartnerGroupIncomingShareControls,
  planMobileIncomingShare,
  type MobileIncomingShareReadyBatch,
  type MobileIncomingShareSnapshot
} from "./mobile-incoming-share";
import {
  mobileIncomingShareConnectionDestinations,
  mobileIncomingShareGroupDestinations,
  mobileIncomingShareOrderedTasks,
  mobileIncomingSharePartnerDestinations,
  mobileIncomingShareTaskDestinations
} from "./mobile-incoming-share-destinations";
import { lazyWallpaperFiles, MobileWallpaperStore, supportsAppWallpaper, visibleAppWallpaper, wallpaperReadingFill, wallpaperSurfaces, type MobileWallpaperSurfaces } from "./mobile-wallpaper";
import { MobilePartnerWallpapers, effectiveWallpaper, privateThreadWallpaperPartner } from "./mobile-partner-wallpaper";
import { MobileWallpaperBackdrop } from "./MobileWallpaperBackdrop";
import { mobileAccentInk, mobileRadius } from "./mobile-surface-style";

// Include the file module in the native Metro bundle. Evaluate it lazily when
// restoring a saved file or opening Photos, without another download on return.
const mobileWallpaper = new MobileWallpaperStore(mobilePlainStorage, supportsAppWallpaper(Platform.OS),
  lazyWallpaperFiles(async () => require("./mobile-wallpaper-files") as typeof import("./mobile-wallpaper-files")));

const partnerWallpapers = new MobilePartnerWallpapers(mobilePlainStorage, Platform.OS === "ios",
  async scope => (require("./mobile-wallpaper-files") as typeof import("./mobile-wallpaper-files")).partnerWallpaperFiles(scope));
const noWallpaperSubscription = () => () => {};
type WallpaperFocus = { readonly ownerKey: string; readonly partnerId: string };

const client = new MobileClient(
  mobileNetwork,
  mobileStorage,
  mobileDiscovery,
  randomUUID,
  Platform.OS,
  Date.now,
  (identity) => mobileInteractionDrafts.clear(identity),
  mobileNewTaskDrafts,
  mobileComposerDrafts,
  mobileAttachmentFiles,
  mobileMediaPreviewFiles,
  mobilePdfPreviewFiles,
  mobileModelPreviewFiles,
  mobileFileShare,
  mobileOfflineCache,
  mobileReadOnlyDictionaryCache,
  mobileFilesThumbnailCache,
  () => mobileDeviceNameSource(Constants.deviceName, Platform.OS),
  mobilePartnerCreationReceipts,
  mobilePartnerDeletionReceipts,
  mobilePartnerRestartReceipts,
  (profileId) => mobileInteractionDrafts.clearProfile(profileId),
  partnerWallpapers
);
client.connectionEntrySupported = mobileEntrySupported;
client.connectionEntryIrohMode = mobileEntryIrohMode();
const saveEditedTaskDraft = (identity: MobileComposerDraftIdentity, draft: MobileComposerDraft) => {
  mobileComposerDrafts.save(identity, draft, client.pairedTaskDraftReplayOwner?.(identity));
};
const readOnlyDictionary = new MobileVoiceDictionaryReadOnlyController(mobileReadOnlyDictionaryCache,
  (profileId, signal) => client.voiceDictionaryReadOnlyTransport(profileId, signal));
const partnerGlancePreferences = new MobilePartnerGlancePreferences(mobilePlainStorage);
const partnerRoster = new MobilePartnerRoster(mobilePlainStorage,
  (profileId, signal) => client.partnerRosterSourceTransport(profileId, signal));
const partnerGroupRoster = new MobilePartnerGroupRoster(mobilePlainStorage,
  (profileId, signal, sourceKey) => client.partnerGroupRosterSourceTransport(profileId, signal, sourceKey));
const mobilePush = new MobilePushController({
  platform: Platform.OS,
  environment: Platform.OS === "android" ? "fcm" : __DEV__ ? "sandbox" : "production",
  ...(Platform.OS === "android" ? {
    androidNotifications: androidNotificationConnection(Constants.expoConfig?.extra?.["jokoAndroidPushConfigured"] === true),
    prepareAndroidChannel: (locale) => prepareAndroidTaskNotificationChannel(mobilePushMessages[locale]["settings.notifications.title"])
  } : {}),
  locale: mobileLocalePreferences.snapshot.effectiveLocale,
  client,
  deviceStore: mobilePushDeviceStore,
  notifications: nativeNotifications,
  digest: mobilePushTokenDigest,
  registrationId: createMobilePushRegistrationId,
  revocationSecret: createMobilePushRevocationSecret
});
const runtimeCommandCatalogCache = new MobileRuntimeCommandCatalogCache();
const mobileComposerImagePaste = new MobileComposerImagePaste(mobileAttachmentFiles);
const mobileCopyLinks = new MobileCopyLinkWriter({
  writeText: async (value) => {
    if (!await Clipboard.setStringAsync(value)) throw new Error("The system clipboard rejected the Joko task link.");
  }
});
const mobileUpdateActions: MobileUpdateActions = {
  onChannelChange: (channel) => mobileUpdates.setChannel(channel),
  onCheck: () => mobileUpdates.manualCheck(),
  onReset: () => mobileUpdates.resetDeviceSettings(),
  onDismissPrompt: () => mobileUpdates.dismissPrompt(),
  onOpenUpdate: (target) => mobileUpdates.openUpdate(target),
  onRecheckForced: () => mobileUpdates.recheckForced()
};
type Page = "home" | "connection" | "new" | "task" | "task-sharing" | "files" | "automations" | "extensions" | "partner-directory" | "partner-network" | "partner-identities" | "partner-resources" | "partners" | "settings" | "connections" | "devices" | "device" | "device-terminal" | "remote-desktop";

interface MobileRemoteDesktopEntry {
  readonly ownerKey: string;
  readonly returnPage: "device" | "task";
  readonly preferredDeviceId?: string;
  readonly inputWindow?: MobileInputHandoffWindow;
  readonly settingsLink?: string;
  readonly retained?: boolean;
}

interface MobilePhotoLibraryLease {
  readonly controls: MobileAttachmentControls;
  readonly scopeKey: string;
  readonly generation: number;
  readonly controller: AbortController;
}

interface MobileComposerImageEditorLease {
  readonly session: MobileComposerImageEditorSession;
  readonly scopeKey: string;
}

interface MobileNewTaskImagePasteLease {
  readonly count: number;
  readonly controller: AbortController;
  readonly controls: MobileAttachmentControls;
  readonly draft: MobileNewTaskEditableDraft;
  readonly generation: number;
  readonly profileId: string;
  readonly snapshot: Promise<MobileNewTaskDraftSnapshot>;
  readonly targetId: string;
}

interface MobileTaskImagePasteLease {
  readonly count: number;
  readonly controller: AbortController;
  readonly controls: MobileAttachmentControls;
  readonly draft: MobileComposerDraft;
  readonly generation: number;
  readonly identity: MobileComposerDraftIdentity;
  readonly snapshot: Promise<MobileComposerDraftSnapshot>;
}

interface MobileRuntimeCommandLoadState {
  readonly ownerKey?: string;
  readonly catalog?: MobileRuntimeCommandCatalog;
  readonly status: MobileRuntimeCommandPaletteStatus;
  readonly error?: string;
}

interface MobileRuntimeCommandDismissal {
  readonly ownerKey: string;
  readonly sourceDraft: MobileComposerDraft;
  readonly selection: MobileComposerSelection;
  readonly activation: MobileRuntimeCommandActivation;
}

interface MobileRuntimeCommandDraftLease {
  readonly ownerKey: string;
  readonly draftIdentityKey: string;
  readonly revision: number;
  readonly sourceDraft: MobileComposerDraft;
  readonly selection: MobileComposerSelection;
  readonly activation: MobileRuntimeCommandActivation;
  readonly runtimeCatalog?: MobileRuntimeCommandCatalog;
}

interface MobileRuntimeCommandPaletteSnapshot {
  readonly visible: boolean;
  readonly ownerKey?: string;
  readonly activation?: MobileRuntimeCommandActivation;
  readonly runtimeCatalog?: MobileRuntimeCommandCatalog;
  readonly items: readonly MobileCommandPaletteCandidate[];
  readonly selectedIndex: number;
  readonly status: MobileRuntimeCommandPaletteStatus;
  readonly draftLease?: MobileRuntimeCommandDraftLease;
}

function useMobileImageGallery(
  locale: MobileSupportedLocale,
  onCommitted: (draft: MobileComposerDraft) => void
) {
  const presenter = useMemo(() => new MobileImageGalleryPresenter(client), []);
  const view = useSyncExternalStore(presenter.subscribe, () => presenter.snapshot);
  const onCommittedRef = useRef(onCommitted); onCommittedRef.current = onCommitted;
  useEffect(() => presenter.close, [presenter]);
  useEffect(() => client.subscribe(() => {
    const current = presenter.snapshot;
    if (current && !client.imageGalleryCurrent(current.descriptor.leaseId)) presenter.close();
  }), [presenter]);
  const open = useCallback((begin: (signal: AbortSignal) => Promise<MobileImageGalleryDescriptor>) => presenter.open(begin), [presenter]);
  const decoded = useCallback((value: MobileImageGalleryNativeDecode): void => {
    const current = presenter.snapshot;
    if (!current?.session || current.busy || current.failed) throw new Error(mobileMessage(locale, "task.error.galleryClosed"));
    client.confirmImageGalleryPageDecoded(current.descriptor.leaseId, current.session.leaseId, current.session.pageId, value);
  }, [presenter, locale]);
  const addOriginal = useCallback(async (signal: AbortSignal): Promise<void> => {
    const current = presenter.snapshot;
    if (!current?.session || current.busy || current.failed) throw new Error(mobileMessage(locale, "task.error.galleryClosed"));
    const draft = await client.addImageGalleryPageToComposer(current.descriptor.leaseId, current.session.leaseId, signal);
    signal.throwIfAborted(); presenter.close(); onCommittedRef.current(draft);
  }, [presenter, locale]);
  const save = useCallback(async (strokes: readonly MobileImageAnnotationStroke[], burned: MobileBurnedImage | undefined, signal: AbortSignal): Promise<void> => {
    const current = presenter.snapshot;
    if (!current?.session || current.busy || current.failed) throw new Error(mobileMessage(locale, "task.error.galleryClosed"));
    const draft = await client.commitImageGalleryPageToComposer(current.descriptor.leaseId, current.session.leaseId, strokes, burned, signal);
    signal.throwIfAborted(); presenter.close(); onCommittedRef.current(draft);
  }, [presenter, locale]);
  const shareOriginal = useCallback(async (signal: AbortSignal, onDispatch: () => void): Promise<void> => {
    const current = presenter.snapshot;
    if (!current?.session || current.busy || current.failed) throw new Error(mobileMessage(locale, "task.error.galleryClosed"));
    await client.shareImageGalleryPageOriginal(current.descriptor.leaseId, current.session.leaseId, signal, onDispatch);
  }, [presenter, locale]);
  const isCurrentFailedPage = (pageKey: string): boolean => {
    const current = presenter.snapshot;
    return current?.pageKey === pageKey && current.failed && !current.busy;
  };
  return { view, open, close: presenter.close, navigate: presenter.navigate, retry: presenter.retry,
    nativeFailed: presenter.nativeFailed, previewFailed: presenter.previewFailed, decoded, addOriginal, shareOriginal, save, isCurrentFailedPage };
}

async function performMobileImageOutput(
  session: MobileComposerImageEditorSession,
  action: MobileImageOutputAction,
  decoded: MobileImageGalleryNativeDecode,
  rendered: MobileImageOutputRenderedImage | undefined,
  signal: AbortSignal,
  locale: MobileSupportedLocale
): Promise<string> {
  const source = await client.prepareImageOutput(session.leaseId, decoded, signal);
  await mobileImageOutput.perform(action, source, rendered, signal);
  return mobileMessage(locale, action === "copy" ? "image.copied"
    : action === "save" ? "image.saved" : "image.shared");
}

export function App() {
  const [partnerSettingsEntry, setPartnerSettingsEntry] = useState<{ readonly profileId: string; readonly sessionId: string; readonly partnerId: string }>();
  const [homePartnerEntry, setHomePartnerEntry] = useState<MobileHomePartnerEntry>();
  useEffect(() => {
    const sync = (): void => { if (client.state.status !== "starting") {
      const sources = client.partnerRosterSources(); partnerRoster.setSources(sources); partnerGroupRoster.setSources(sources);
    } };
    sync(); return client.subscribe(sync);
  }, []);
  const state = useSyncExternalStore((listener) => client.subscribe(listener), () => client.state);
  const theme = useSyncExternalStore(
    (listener) => mobileThemePreferences.subscribe(listener),
    () => mobileThemePreferences.snapshot
  );
  const incomingShare = useSyncExternalStore(
    (listener) => mobileIncomingShare.subscribe(listener),
    () => mobileIncomingShare.snapshot
  );
  const diagnostics = useSyncExternalStore(
    (listener) => mobileDiagnostics.subscribe(listener),
    () => mobileDiagnostics.snapshot
  );
  const locale = useSyncExternalStore(
    (listener) => mobileLocalePreferences.subscribe(listener),
    () => mobileLocalePreferences.snapshot
  );
  const voiceDictionary = useSyncExternalStore(
    (listener) => mobileVoicePreferences.subscribe(listener),
    () => mobileVoicePreferences.snapshot
  );
  const updates = useSyncExternalStore(
    (listener) => mobileUpdates.subscribe(listener),
    () => mobileUpdates.snapshot
  );
  const push = useSyncExternalStore(
    (listener) => mobilePush.subscribe(listener),
    () => mobilePush.snapshot
  );
  const [page, setPageState] = useState<Page>("home");
  const [taskPath, setTaskPath] = useState<MobileTaskPath>();
  const nativeIntentHistoryRef = useRef<AbortController | undefined>(undefined);
  const retireNativeIntentHistory = useCallback(() => {
    const history = nativeIntentHistoryRef.current;
    nativeIntentHistoryRef.current = undefined;
    history?.abort();
  }, []);
  const [connectionReturn, setConnectionReturn] = useState<"home" | "extensions">("home");
  const setPage = useCallback((next: Page, returnTo: "home" | "extensions" = "home") => {
    if (next !== "task") retireNativeIntentHistory();
    if (next !== "task" && next !== "files" && next !== "remote-desktop") setTaskPath(undefined);
    setConnectionReturn(next === "connection" ? returnTo : "home");
    setPageState(next);
  }, [retireNativeIntentHistory]);
  const [taskInvitation, setTaskInvitation] = useState<string>();
  const consumeTaskInvitation = useCallback((invitation: string) => {
    setTaskInvitation(current => current === invitation ? undefined : current);
  }, []);
  const [deviceInvitation, setDeviceInvitation] = useState<string>();
  const [deviceReview, setDeviceReview] = useState<DeviceAuthorizationReview>();
  const [sharingSessionId, setSharingSessionId] = useState<string>();
  const [sharingLeaveJoinId, setSharingLeaveJoinId] = useState<string>();
  useEffect(() => { if (taskInvitation && state.status === "connected") setPage("task-sharing"); }, [setPage, taskInvitation, state.status]);
  const [filesInitialSource, setFilesInitialSource] = useState<MobileFilesComposerSource>();
  const [partnerReturnPage, setPartnerReturnPage] = useState<"home" | "task">("home");
  const [menuOpen, setMenuOpen] = useState(false);
  const [homeDrawerMounted, setHomeDrawerMounted] = useState(false);
  const [homeSearchFocusRequest, setHomeSearchFocusRequest] = useState(0);
  const taskHomeNavigationRef = useRef<TaskHomeNavigationPort | undefined>(undefined);
  const registerTaskHomeNavigation = useCallback((port: TaskHomeNavigationPort) => {
    taskHomeNavigationRef.current = port;
    return () => { if (taskHomeNavigationRef.current === port) taskHomeNavigationRef.current = undefined; };
  }, []);
  const homeSourceKey = mobileHomeSourceKey(state);
  const { view: homeViewState, change: setHomeViewState } = useMobileHomeViewPreference(homeSourceKey,
    state.saved.some(profile => profile.profileId === state.activeProfileId) ? mobilePlainStorage : undefined);
  const homeScrollOffsets = useRef(new Map<string, number>());
  const [focusTaskComposer, setFocusTaskComposer] = useState(false);
  const [incomingShareRequestRevision, setIncomingShareRequestRevision] = useState(0);
  const [nativeIntentRevision, setNativeIntentRevision] = useState(0);
  const [nativeIntentRecovery, setNativeIntentRecovery] = useState<MobileNativeIntentRecovery>();
  const [nativeIntentMessageFocus, setNativeIntentMessageFocus] = useState<MobileTaskMessageFocus>();
  const homeMessageFocusRequest = useRef(0);
  const [homeReadingPosition, setHomeReadingPosition] = useState<MobileTaskReadingPosition>();
  const handleReadingPosition = useCallback((position: MobileTaskReadingPosition) => {
    setHomeReadingPosition(current => current === position ? undefined : current);
  }, []);
  const [foreground, setForeground] = useState(AppState.currentState === "active");
  const [incomingNetworkId, setIncomingNetworkId] = useState<string>();
  const [networkNotice, setNetworkNotice] = useState<MobileNetworkNotice>();
  const [homeNetwork, setHomeNetwork] = useState<import("./mobile-partner-network").MobileHomeNetworkSelection>();
  useEffect(() => {
    if (!foreground || push.status === "loading" || push.status === "unsupported-platform" || state.status === "starting") return;
    const scope = new AbortController();
    const update = () => reconcileNetworkNotices(presentedGroupNotifications, {
      enabled: push.enabled && push.status !== "permission-denied",
      authority: () => client.mobilePushAuthority(), api: () => client.partnerNetworkApi()
    }, scope.signal);
    let timer: ReturnType<typeof setTimeout>;
    const poll = () => { void update().catch(() => true).then(pending => {
      if (!scope.signal.aborted && push.enabled && pending) timer = setTimeout(poll, 5000);
    }); };
    poll();
    return () => { scope.abort(); clearTimeout(timer); };
  }, [foreground, state.status, state.activeProfileId, push.status, push.enabled]);
  const groupDraftStore = incomingShare.busy || incomingShare.batch?.status === "ready" && incomingShare.batch.claim?.destinationKind === "partner_group"
    ? undefined : mobileComposerDrafts;
  const [nativeIntentGroupSelection, setNativeIntentGroupSelection] = useState<MobilePartnerGroupSelection>();
  const [pendingShortcutAction, setPendingShortcutAction] = useState<ShortcutForegroundAction>();
  const [shortcutNewTaskLaunch, setShortcutNewTaskLaunch] = useState<ShortcutLaunchComposerRequest>();
  const consumePendingShortcutAction = useCallback((id: string) => {
    setPendingShortcutAction(current => current?.id === id ? undefined : current);
  }, []);
  const consumeShortcutNewTaskLaunch = useCallback((nonce: string) => {
    setShortcutNewTaskLaunch(current => current?.nonce === nonce ? undefined : current);
  }, []);
  const [deviceId, setDeviceId] = useState<string>();
  const [deviceTerminal, setDeviceTerminal] = useState<{ deviceId: string; title: string; profile: string }>();
  const terminalProfile = state.saved.find(profile => profile.profileId === state.activeProfileId);
  const terminalProfileKey = terminalProfile && JSON.stringify([terminalProfile.profileId, terminalProfile.connectionId,
    terminalProfile.serverId, terminalProfile.origin, terminalProfile.entryId, terminalProfile.endpointPublicKey]);
  const terminalTarget = deviceTerminal && state.owner?.devices.find(device => device.deviceId === deviceTerminal.deviceId);
  const currentDeviceTerminal = deviceTerminal?.profile === terminalProfileKey
    && (state.status !== "connected" || state.owner === undefined || terminalTarget?.kind === DeviceKind.DESKTOP && !terminalTarget.revoked)
    ? deviceTerminal : undefined;
  const backFromDeviceTerminal = () => { setDeviceTerminal(undefined); setPage("device"); };
  const [remoteDesktopEntry, setRemoteDesktopEntry] = useState<MobileRemoteDesktopEntry>();
  const deviceWake = useMobileDeviceWake(foreground && (page === "devices" || page === "device")
    ? client.deviceWakeTransport() : undefined, randomUUID, state.owner?.devices);
  useEffect(() => {
    if (!foreground || state.status !== "connected" || updates.forced
      || (!client.replayPairedTaskDrafts && !client.replayPairedNewTaskDraft)) return;
    const lifetime = new AbortController();
    const openEditorId = page === "task" ? state.selectedId : undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = 1000;
    const run = () => {
      const again = (retry: boolean) => {
        if (!retry || lifetime.signal.aborted) return;
        timer = setTimeout(run, delay);
        delay = Math.min(delay * 2, 15_000);
      };
      const task = client.replayPairedTaskDrafts?.(openEditorId, lifetime.signal);
      const newTask = page === "new" ? undefined : client.replayPairedNewTaskDraft?.(lifetime.signal);
      void Promise.allSettled([task, newTask]).then(results => again(results.some(result => result.status === "rejected" || result.value)));
    };
    run();
    return () => { lifetime.abort(); if (timer !== undefined) clearTimeout(timer); };
  }, [foreground, page, state.activeProfileId, state.owner?.generation, state.selectedId, state.status, updates.forced]);
  useMobileHomeSurfaces(client, state, locale.effectiveLocale, foreground);
  const [remoteDesktopForeground, setRemoteDesktopForeground] = useState(AppState.currentState === "active");
  const remoteDesktopLifecycle = useRef<MobileRemoteDesktopLifecycleHandler | undefined>(undefined);
  const registerRemoteDesktopLifecycle = useCallback((handler: MobileRemoteDesktopLifecycleHandler) => {
    remoteDesktopLifecycle.current = handler;
    return () => { if (remoteDesktopLifecycle.current === handler) remoteDesktopLifecycle.current = undefined; };
  }, []);
  useEffect(() => {
    readOnlyDictionary.setSources(mobileReadOnlyDictionarySources(state.saved));
  }, [state.saved]);
  const homeMenuButtonRef = useRef<View>(null);
  const pendingHomeMenuActionRef = useRef<(() => void) | undefined>(undefined);
  const openedIncomingShareRef = useRef<string | undefined>(undefined);
  const retiredIncomingShareRef = useRef<string | undefined>(undefined);
  const diagnosticConnectionKeyRef = useRef<string | undefined>(undefined);
  const nativeIntentDeliveryRef = useRef<MobileNativeIntentDelivery | null>(null);
  const nativeIntentExecutingRef = useRef(false);
  const nativeIntentConnectingRef = useRef(false);
  const externalIntentFenceRef = useRef<MobileExternalIntentFence | null>(null);
  const appMountedRef = useRef(true);
  const externalNavigationRevisionRef = useRef(0);
  if (nativeIntentDeliveryRef.current === null) nativeIntentDeliveryRef.current = new MobileNativeIntentDelivery();
  if (externalIntentFenceRef.current === null) externalIntentFenceRef.current = new MobileExternalIntentFence();
  const offerNativeUrl = useCallback((url: string, source?: MobileConversationNavigation | "notification"): boolean => {
    try {
      const incoming = parseDeviceLink(url);
      externalNavigationRevisionRef.current++;
      nativeIntentDeliveryRef.current!.invalidate();
      retireNativeIntentHistory();
      if (nativeIntentConnectingRef.current) client.cancel();
      if (incoming.kind === 'review') { setDeviceReview(incoming.review); setDeviceInvitation(undefined); }
      else { setDeviceReview(undefined); setDeviceInvitation(url); client.setConnectionMode('add'); setPage('connection'); }
      return true;
    } catch { /* Other links use their own parsers. */ }
    try {
      parseTaskShareInvitation(url);
      externalNavigationRevisionRef.current++;
      nativeIntentDeliveryRef.current!.invalidate();
      if (nativeIntentConnectingRef.current) client.cancel();
      setDeviceReview(undefined); setTaskInvitation(url); setPage("task-sharing"); return true;
    } catch { /* Other native intents have their own parser. */ }
    if (isMobileIncomingShareUrl(url)) {
      setDeviceReview(undefined);
      externalNavigationRevisionRef.current++;
      externalIntentFenceRef.current!.offerShare();
      nativeIntentDeliveryRef.current!.invalidate();
      retireNativeIntentHistory();
      if (nativeIntentConnectingRef.current) client.cancel();
      setIncomingShareRequestRevision((value) => value + 1);
      void mobileIncomingShare.refresh().catch(() => undefined);
      return true;
    }
    if (isJokoShortcutUrl(url)) {
      const shortcutAction = parseShortcutDeepLink(url);
      if (shortcutAction) {
        setDeviceReview(undefined);
        externalNavigationRevisionRef.current++;
        nativeIntentDeliveryRef.current!.invalidate();
        retireNativeIntentHistory();
        if (nativeIntentConnectingRef.current) client.cancel();
        setPendingShortcutAction(shortcutAction);
        return true;
      }
      return false;
    }
    const intent = parseMobileNativeIntent(url);
    if (intent !== undefined && nativeIntentDeliveryRef.current!.offer(url, Date.now(), source)) {
      setDeviceReview(undefined);
      externalNavigationRevisionRef.current++;
      externalIntentFenceRef.current!.offerNative(intent);
      retireNativeIntentHistory();
      if (nativeIntentConnectingRef.current) client.cancel();
      setNativeIntentRevision((value) => value + 1);
      return true;
    }
    return false;
  }, [retireNativeIntentHistory, setPage]);
  const openDerivationOrigin = useCallback(async (authorityKey: string, signal: AbortSignal): Promise<boolean> => {
    const revision = externalNavigationRevisionRef.current;
    const url = await client.prepareTaskDerivationOrigin(authorityKey, signal);
    return url !== undefined && !signal.aborted && appMountedRef.current && AppState.currentState === "active"
      && revision === externalNavigationRevisionRef.current && offerNativeUrl(url);
  }, [offerNativeUrl]);
  const scheme = useColorScheme();
  const dark = resolveMobileDarkTheme(theme.preference, scheme);
  const appWallpaper = useSyncExternalStore(mobileWallpaper.subscribe, () => mobileWallpaper.snapshot);
  const [partnerFocus, setPartnerFocus] = useState<WallpaperFocus>();
  const focusedPartnerId = partnerWallpapers.supported && foreground && !deviceReview && !updates.forced
    ? page === "task" && partnerFocus && partnerFocus.ownerKey === client.partnerConversationTransport()?.ownerKey
      ? partnerFocus.partnerId
      : page === "partners" ? privateThreadWallpaperPartner(state.partnerPrivate) : undefined
    : undefined;
  const focusedWallpaper = focusedPartnerId ? client.partnerWallpaper(focusedPartnerId) : undefined;
  const partnerChoice = useSyncExternalStore(focusedWallpaper?.subscribe ?? noWallpaperSubscription, () => focusedWallpaper?.snapshot);
  useEffect(() => { void focusedWallpaper?.hydrate().catch(() => undefined); }, [focusedWallpaper]);
  const wallpaper = effectiveWallpaper(appWallpaper, partnerChoice);
  const activeWallpaper = !updates.forced && !deviceReview && page !== "remote-desktop"
    && !mobileConnectionStageRequired(state.activeProfileId, page) ? visibleAppWallpaper(wallpaper) : undefined;
  useLayoutEffect(() => {
    if (Platform.OS === "android" && theme.status !== "loading") {
      Appearance.setColorScheme(theme.preference === "system" ? "unspecified" : theme.preference);
    }
  }, [theme.preference, theme.status]);
  const colors = useMemo(() => {
    const baseBackground = dark ? "#15191d" : "#f7f6f3";
    const baseSurface = dark ? "#24292d" : "#ffffff";
    const brandBackground = dark ? "#302920" : "#fff1db";
    return {
      canvas: activeWallpaper ? "transparent" : undefined,
      background: baseBackground,
      surface: activeWallpaper ? wallpaperReadingFill(baseSurface, dark, wallpaper.appearance) : baseSurface,
      wallpaper: activeWallpaper ? wallpaperSurfaces(baseSurface, baseBackground, brandBackground, dark, wallpaper.appearance) : undefined,
      ink: dark ? "#f4f4f2" : "#242a2d", muted: dark ? "#adb6b7" : "#637073",
      border: dark ? "#394246" : "#e1e2df", accent: "#ff9800", negative: "#cc634e",
      positive: dark ? "#69c49f" : "#197451", warning: dark ? "#f4b84f" : "#925800",
      brandBackground, dark
    };
  }, [dark, activeWallpaper, wallpaper.appearance]);

  useEffect(() => {
    appMountedRef.current = true;
    const lifecycle = new MobileAppLifecycleCoordinator(AppState.currentState);
    void mobileThemePreferences.hydrate();
    void mobileWallpaper.hydrate().catch(() => undefined);
    void mobileLocalePreferences.hydrate();
    void mobileVoicePreferences.hydrate();
    void mobileHandheld()?.read().catch(() => undefined);
    void mobileUpdates.start(AppState.currentState === "active");
    let diagnosticsStopped = false;
    let diagnosticsState = AppState.currentState;
    let diagnosticsTick = performance.now();
    void mobileDiagnostics.hydrate().then(async () => {
      if (diagnosticsStopped) return;
      mobileDiagnostics.record("app.started", { state: mobileDiagnosticAppState(diagnosticsState) });
      await mobileDiagnostics.flush().catch(() => undefined);
      await mobileDiagnostics.maintainExportCache().catch(() => undefined);
    });
    void mobileImageOutput.maintain().catch(() => undefined);
    void mobileFileShare.maintain().catch(() => undefined);
    void mobileIncomingShare.refresh().catch(() => undefined);
    client.setForeground(lifecycle.transportForeground);
    void client.start();
    const subscription = AppState.addEventListener("change", (status) => {
      const transition = lifecycle.transition(status);
      const foreground = transition.interactive;
      if (!foreground) remoteDesktopLifecycle.current?.(transition);
      if (transition.enteredBackground) retireNativeIntentHistory();
      diagnosticsState = status;
      diagnosticsTick = performance.now();
      setForeground(foreground);
      mobilePush.handleAppStateChange(status);
      if (transition.transportForeground !== undefined) {
        client.setForeground(transition.transportForeground);
        setRemoteDesktopForeground(transition.transportForeground);
      }
      if (foreground) remoteDesktopLifecycle.current?.(transition);
      void mobileUpdates.handleAppStateChange(status);
      mobileDiagnostics.record("app.lifecycle", { state: mobileDiagnosticAppState(status) });
      if (foreground) void mobileIncomingShare.refresh().catch(() => undefined);
      if (foreground) mobileLocalePreferences.refreshSystemLocale();
      if (transition.enteredBackground) {
        void mobileComposerDrafts.flush().catch(() => undefined);
        void mobileInteractionDrafts.flush().catch(() => undefined);
        void mobileNewTaskDrafts.flush().catch(() => undefined);
        void mobileDiagnostics.flush().catch(() => undefined);
      }
    });
    let networkStopped = false;
    let networkSubscription: { remove(): void } | undefined;
    let previousNetwork: MobileNetworkPath | undefined;
    let networkRevision = 0;
    void import("expo-network").then(({ addNetworkStateListener, getNetworkStateAsync }) => {
      if (networkStopped) return;
      networkSubscription = addNetworkStateListener((network) => {
        networkRevision += 1;
        const changed = mobileNetworkPathChanged(previousNetwork, network);
        previousNetwork = network;
        if (!changed || AppState.currentState !== "active") return;
        client.notifyNetworkChanged();
      });
      const seedRevision = networkRevision;
      void getNetworkStateAsync().then((network) => {
        if (!networkStopped && networkRevision === seedRevision && previousNetwork === undefined) {
          previousNetwork = network;
        }
      }).catch(() => undefined);
    }).catch(() => undefined);
    const diagnosticTimer = setInterval(() => {
      const nextTick = performance.now();
      if (diagnosticsState === "active" && nextTick - diagnosticsTick > 3_000) {
        mobileDiagnostics.record("js.stall", { elapsedMs: Math.min(86_400_000, Math.round(nextTick - diagnosticsTick - 2_000)) });
      }
      diagnosticsTick = nextTick;
      if (mobileDiagnostics.snapshot.enabled) void mobileDiagnostics.flush().catch(() => undefined);
    }, 2_000);
    const removeLinking = installMobileNativeIntentLinking(Linking, offerNativeUrl);
    void mobilePush.start(url => offerNativeUrl(url, "notification"), lifecycle.transportForeground);
    mobilePush.handleAppStateChange(AppState.currentState);
    return () => {
      appMountedRef.current = false;
      nativeIntentDeliveryRef.current!.invalidate();
      retireNativeIntentHistory();
      if (nativeIntentConnectingRef.current) client.cancel();
      diagnosticsStopped = true;
      clearInterval(diagnosticTimer);
      subscription.remove();
      networkStopped = true;
      networkSubscription?.remove();
      removeLinking();
      mobilePush.stop();
      client.setForeground(false);
      void mobileComposerDrafts.flush().catch(() => undefined);
      void mobileInteractionDrafts.flush().catch(() => undefined);
      void mobileNewTaskDrafts.flush().catch(() => undefined);
      void mobileDiagnostics.flush().catch(() => undefined);
    };
  }, [offerNativeUrl, retireNativeIntentHistory]);

  useEffect(() => {
    mobilePush.setLocale(locale.effectiveLocale);
  }, [locale.effectiveLocale]);

  useEffect(() => {
    if (!foreground || nativeIntentExecutingRef.current || state.status === "starting" || state.status === "connecting"
      || theme.status === "loading" || locale.status === "loading") return;
    const delivery = nativeIntentDeliveryRef.current!;
    const claim = delivery.take(true);
    if (!claim) return;
    if (claim.taskLink && !taskLocationSelected(client.state, claim.taskLink.source)) {
      delivery.complete(claim);
      return;
    }
    nativeIntentExecutingRef.current = true;
    const history = (claim.intent.kind === "session" && claim.intent.messageId !== undefined)
      || (claim.intent.kind === "group" && claim.intent.position !== undefined)
      ? new AbortController() : undefined;
    let messagePage: { readonly profileId: string | undefined; readonly sessionId: string | undefined } | undefined;
    let groupSelection: MobilePartnerGroupSelection | undefined;
    let groupNotice: MobileNetworkNotice | undefined;
    const navigationRevision = externalNavigationRevisionRef.current;
    void executeMobileNativeIntent(claim, {
      isCurrent: candidate => delivery.isCurrent(candidate) && history?.signal.aborted !== true
        && (!candidate.taskLink || taskLocationAvailable(client.state, candidate.taskLink.destination))
        && (messagePage === undefined || (nativeIntentHistoryRef.current === history && AppState.currentState === "active"
          && client.state.activeProfileId === messagePage.profileId && client.state.selectedId === messagePage.sessionId))
    }, {
      snapshot: () => projectMobileNativeIntentSnapshot(client.state),
      connectProfile: async (profileId) => {
        nativeIntentConnectingRef.current = true;
        try { await client.connectSaved(profileId); }
        finally { nativeIntentConnectingRef.current = false; }
      },
      selectSession: (sessionId) => client.select(sessionId),
      loadGroup: async (groupId, position) => {
        if (position) {
          const api = client.partnerNetworkApi();
          if (!api) throw new Error("The group owner is unavailable.");
          if (claim.notification) {
            groupNotice = await loadNetworkNotice(api, groupId, position);
            return;
          }
          const serverId = claim.intent.kind === "group" ? claim.intent.serverId : undefined;
          const activeServer = client.state.node?.serverId;
          if (!serverId || !activeServer || !history) throw new Error("Missing group link source.");
          nativeIntentHistoryRef.current = history;
          const room = await readNetworkMessageLink(api, activeServer, { serverId, groupId, position }, history.signal);
          if (!room || client.partnerNetworkApi()?.ownerKey !== api.ownerKey) throw new Error("Group message unavailable.");
          groupNotice = { ownerKey: api.ownerKey, room, position };
          return;
        }
        const profileId = client.state.activeProfileId; if (!profileId) throw new Error("The group owner is unavailable.");
        groupSelection = await client.openPartnerGroupRosterSource(profileId, groupId, new AbortController().signal);
      },
      showGroup: groupId => {
        if (groupNotice) {
          if (client.partnerNetworkApi()?.ownerKey !== groupNotice.ownerKey || AppState.currentState !== "active"
            || navigationRevision !== externalNavigationRevisionRef.current) return;
          setRemoteDesktopEntry(undefined); setIncomingNetworkId(undefined); setNetworkNotice(groupNotice); setPage("partner-network");
          return;
        }
        if (!groupSelection || groupSelection.groupId !== groupId || !client.partnerGroupSourceClaimCurrent(groupSelection)) return;
        setRemoteDesktopEntry(undefined); setNativeIntentGroupSelection(groupSelection); setPage("partner-directory");
      },
      loadAround: (eventId) => client.around(eventId, history?.signal, { allowNewer: true }),
      loadOlder: () => client.older(history?.signal),
      returnLatest: () => client.latest(),
      showPage: next => {
        if (next === "task") {
          const destination = claim.taskLink?.destination;
          setTaskPath(destination && "previous" in destination && destination.previous && taskLocationSelected(client.state, destination)
            ? destination : undefined);
        }
        if (next === "task" && history && !messagePage) {
          nativeIntentHistoryRef.current = history;
          messagePage = { profileId: client.state.activeProfileId, sessionId: client.state.selectedId };
        }
        setPage(next);
      },
      showSavedConnections: () => client.setConnectionMode("saved"),
      showRecovery: setNativeIntentRecovery,
      clearRecovery: () => setNativeIntentRecovery(undefined),
      focusMessage: setNativeIntentMessageFocus,
      clearMessageFocus: () => setNativeIntentMessageFocus(undefined),
      focusApplication: () => undefined
    }).finally(() => {
      if (nativeIntentHistoryRef.current === history) nativeIntentHistoryRef.current = undefined;
      delivery.complete(claim);
      nativeIntentExecutingRef.current = false;
      if (appMountedRef.current) setNativeIntentRevision((value) => value + 1);
    });
  }, [foreground, locale.status, nativeIntentRevision, setPage, state.status, theme.status]);

  useEffect(() => {
    if (Platform.OS === "ios" && diagnostics.enabled) return observeHoldInterruptions(mobileDiagnostics);
  }, [diagnostics.enabled]);

  useEffect(() => {
    if (!diagnostics.enabled) {
      diagnosticConnectionKeyRef.current = undefined;
      return;
    }
    const key = `${state.status}\u001f${foreground}`;
    if (diagnosticConnectionKeyRef.current === key) return;
    diagnosticConnectionKeyRef.current = key;
    mobileDiagnostics.record("connection.state", { state: state.status, foreground });
  }, [diagnostics.enabled, foreground, state.status]);

  useEffect(() => {
    const batch = incomingShare.batch;
    const navigationKey = batch
      ? `${batch.batchId}\u001f${incomingShareRequestRevision}`
      : incomingShareRequestRevision > 0 && !incomingShare.busy
        ? `empty\u001f${incomingShareRequestRevision}` : undefined;
    if (!foreground || !navigationKey || openedIncomingShareRef.current === navigationKey || !state.activeProfileId
      || !externalIntentFenceRef.current!.shareMayNavigate()) return;
    openedIncomingShareRef.current = navigationKey;
    setRemoteDesktopEntry(undefined);
    setPage("new");
  }, [foreground, incomingShare.batch, incomingShare.busy, incomingShareRequestRevision, state.activeProfileId]);

  useEffect(() => {
    const batch = incomingShare.batch;
    if (!batch || !mobileIncomingShareProfileRetired(
      batch,
      state.activeProfileId,
      state.status === "starting",
      state.saved.map((profile) => profile.profileId)
    )
      || incomingShare.busy) return;
    const retirement = `${batch.batchId}\u001f${state.activeProfileId ?? "forgotten"}`;
    if (retiredIncomingShareRef.current === retirement) return;
    retiredIncomingShareRef.current = retirement;
    void mobileIncomingShare.discard(batch.batchId).catch(() => {
      openedIncomingShareRef.current = undefined;
      if (client.state.activeProfileId) setPage("new");
    });
  }, [incomingShare.batch, incomingShare.busy, state.activeProfileId, state.saved, state.status]);

  useEffect(() => {
    if (!state.activeProfileId && state.status !== "starting") {
      setMenuOpen(false);
      if (page !== "connection" && page !== "settings") setPage("home");
    }
    if ((page === "task" || page === "files") && !state.selectedId) setPage("home");
    if (page === "files" && state.status === "connected" && !client.canOpenFiles()) {
      client.closeFiles();
      setPage(state.selectedId ? "task" : "home");
    }
    if (page === "device" && state.status === "connected" && state.owner
      && !state.owner.devices.some((device) => device.deviceId === deviceId)) setPage("devices");
    if (page === "device-terminal" && !currentDeviceTerminal) { setDeviceTerminal(undefined); setPage("devices"); }
  }, [state.status, state.activeProfileId, state.selectedId, state.owner, deviceId, currentDeviceTerminal, page]);

  useEffect(() => {
    if (page !== "partners" && state.partnerPrivate.open) client.closePartnerPrivate();
  }, [page, state.partnerPrivate.open]);

  useEffect(() => {
    if (nativeIntentMessageFocus && (nativeIntentMessageFocus.sessionId !== state.selectedId
      || (nativeIntentMessageFocus.homeSourceKey !== undefined && nativeIntentMessageFocus.homeSourceKey !== homeSourceKey))) {
      setNativeIntentMessageFocus(undefined);
    }
  }, [homeSourceKey, nativeIntentMessageFocus, state.selectedId]);

  useEffect(() => {
    if (updates.prompt || updates.forced) setMenuOpen(false);
  }, [updates.forced, updates.prompt]);

  const common = { colors, state, locale: locale.effectiveLocale };
  const connectionRequired = !state.activeProfileId;
  const remoteDesktopTransport = client.remoteDesktopTransport(remoteDesktopEntry?.inputWindow);
  useEffect(() => {
    if (remoteDesktopEntry && (updates.forced || !state.activeProfileId
      || remoteDesktopTransport?.ownerKey !== remoteDesktopEntry.ownerKey
      || (page !== "remote-desktop" && !remoteDesktopEntry.retained))) {
      setRemoteDesktopEntry(undefined);
      if (remoteDesktopEntry.inputWindow && page === "remote-desktop") setPage(state.selectedId ? "task" : "home");
    }
  }, [remoteDesktopEntry, remoteDesktopTransport?.ownerKey, updates.forced, state.activeProfileId, state.selectedId, page]);
  const openRemoteDesktop = (returnPage: MobileRemoteDesktopEntry["returnPage"], preferredDeviceId?: string, inputWindow?: MobileInputHandoffWindow): void => {
    const transport = client.remoteDesktopTransport(inputWindow);
    if (!transport || !foreground || state.status !== "connected") return;
    setRemoteDesktopEntry({ ownerKey: transport.ownerKey, returnPage, inputWindow, ...(preferredDeviceId ? { preferredDeviceId } : {}) });
    setPage("remote-desktop");
  };
  const closeRemoteDesktop = (retained = false): void => {
    const target = remoteDesktopEntry?.returnPage;
    setRemoteDesktopEntry(retained && remoteDesktopEntry ? { ...remoteDesktopEntry, retained: true } : undefined);
    if (page === "remote-desktop") setPage(target === "device" && deviceId && state.owner?.devices.some((device) => device.deviceId === deviceId)
      ? "device" : target === "task" && state.selectedId ? "task" : "home");
  };
  const restoreRemoteDesktop = (): void => {
    if (!remoteDesktopEntry || remoteDesktopTransport?.ownerKey !== remoteDesktopEntry.ownerKey) return;
    setRemoteDesktopEntry({ ...remoteDesktopEntry, retained: false });
    setPage("remote-desktop");
  };
  const queueHomeMenuAction = (action: () => void, taskIntent?: MobileHomeNavigationIntent): void => {
    if (pendingHomeMenuActionRef.current) return;
    if (mobileHomeSourceKey(state) !== mobileHomeSourceKey(client.state) || state.selectedId !== client.state.selectedId) {
      setMenuOpen(false); return;
    }
    const port = page === "task" ? taskHomeNavigationRef.current : undefined;
    const delivery = port ? port(taskIntent ?? { kind: "page", action }, true) : action;
    if (!delivery) return;
    pendingHomeMenuActionRef.current = delivery;
    setMenuOpen(false);
  };
  const handleComposerFocused = useCallback(() => setFocusTaskComposer(false), []);
  const returnFromFiles = (): void => { setPage(client.state.selectedId ? "task" : "home"); };
  const focusHomeSearchMatch = (match?: MobileHomeSearchMatch, restoreReading = false): void => {
    const current = client.state;
    const focus = match !== undefined && AppState.currentState === "active"
      ? projectMobileHomeSearchMessageFocus(current, match, --homeMessageFocusRequest.current) : undefined;
    setNativeIntentMessageFocus(focus ? { ...focus, homeSourceKey: mobileHomeSourceKey(current),
      homeTaskSourceKey: current.window === undefined ? client.taskHeaderSourceKey() : undefined } : undefined);
    setHomeReadingPosition(restoreReading && match === undefined ? client.taskReadingPosition() : undefined);
  };
  const cardSourceKey = page === "task" ? client.taskHeaderSourceKey() : undefined;
  const backLink = page === "task" && taskPath?.previous && !remoteDesktopEntry && foreground && !updates.prompt && !updates.forced
    ? planMobileTaskLink(state, taskPath) : undefined;
  const visitLink = (link: MobileConversationNavigation, authorized?: () => boolean): boolean | Promise<boolean> => {
    const revision = externalNavigationRevisionRef.current;
    const ready = () => !!cardSourceKey && client.taskHeaderSourceKey() === cardSourceKey && appMountedRef.current
      && revision === externalNavigationRevisionRef.current && AppState.currentState === "active"
      && taskLocationSelected(client.state, link.source) && taskLocationAvailable(client.state, link.destination)
      && (!authorized || authorized());
    if (!ready()) return false;
    if (link.destination === link.source) return offerNativeUrl(link.url, link);
    const port = taskHomeNavigationRef.current;
    if (!port) return false;
    let accepted = false;
    const deliver = port({ kind: "conversation", action: () => {
      accepted = ready() && offerNativeUrl(link.url, link);
      return accepted;
    } }, true);
    return deliver ? deliver().then(() => accepted) : false;
  };
  const openConversation = (href: string, authorized?: () => boolean): boolean | Promise<boolean> => {
    const plan = href.startsWith("joko://partner-group/")
      ? planMobileGroupLink(client.state, taskPath, href)
      : planMobileTaskLink(client.state, taskPath, href);
    return plan !== undefined && visitLink(plan, authorized);
  };
  const taskSettings = page === "task" && foreground && !updates.forced && !updates.prompt && !remoteDesktopEntry
    && cardSourceKey && state.node?.serverId && state.status === "connected" && state.taskSource?.kind !== "joined"
    && state.selectedId && state.owner?.sessions.some(row => row.sessionId === state.selectedId) && remoteDesktopTransport
    ? { serverId: state.node.serverId, open: (settingsLink: string) => {
      const current = client.state;
      if (!appMountedRef.current || AppState.currentState !== "active" || current.status !== "connected"
        || current.activeProfileId !== state.activeProfileId || current.selectedId !== state.selectedId || current.taskSource?.kind === "joined"
        || current.node?.serverId !== state.node?.serverId || parseTaskSettingsLink(settingsLink)?.deviceId !== current.node?.serverId
        || client.taskHeaderSourceKey() !== cardSourceKey || client.remoteDesktopTransport()?.ownerKey !== remoteDesktopTransport.ownerKey) return false;
      setRemoteDesktopEntry({ ownerKey: remoteDesktopTransport.ownerKey, returnPage: "task", settingsLink });
      setPage("remote-desktop");
      return true;
    } } : undefined;
  return (
    <SafeAreaProvider>
      <MobileLinkspanHost />
      <MobileAdaptiveWindowProvider>
      <MobileNavigationFrame dark={dark} onBack={() => {
        if (!foreground || updates.forced || updates.prompt) return false;
        if (backLink) return visitLink(backLink) !== false;
        if (page === "task-sharing") {
          setSharingSessionId(undefined); void client.select().then(() => setPage("settings")); return true;
        }
        if (page === "partner-identities" || page === "partner-network") { setPage("partner-directory"); return true; }
        if (page === "device-terminal") { backFromDeviceTerminal(); return true; }
        if (page === "device") { setPage("devices"); return true; }
        if (page === "files") { returnFromFiles(); return true; }
        if (["settings", "connections", "devices", "automations", "extensions", "partner-resources"].includes(page)) {
          setPage("home"); return true;
        }
        return false;
      }}>
      <MobilePartnerAvatarProvider transport={client.partnerAvatarTransport()}>
      <MobilePartnerVoiceSurface client={client} colors={colors} locale={locale.effectiveLocale} enabled={!updates.forced}>
      <ShortcutsBridge
        client={client}
        state={state}
        locale={locale.effectiveLocale}
        enabled={!updates.forced}
        attachmentFiles={mobileAttachmentFiles}
        generateId={randomUUID}
        pendingDeepLinkAction={pendingShortcutAction}
        onDeepLinkActionConsumed={consumePendingShortcutAction}
        onOpenPage={next => setPage(next)}
        onOpenRemoteDesktop={targetDeviceId => openRemoteDesktop("task", targetDeviceId)}
        onOpenNewTaskShortcut={launch => {
          setShortcutNewTaskLaunch(launch);
          setPage("new");
        }}
      />
      <MobileTaskActivityProvider client={client} state={state} foreground={foreground && !updates.forced} locale={locale.effectiveLocale} colors={colors} onManage={() => setPage("devices")}>
      <MobileMcpAppViewsProvider ownerKey={JSON.stringify([state.activeProfileId, state.origin, state.node?.serverId, state.status])} bind={sessionId => client.mcpAppApi(sessionId)}
        navigate={(source, value, target, authorized) => {
          const latest = client.state;
          if (!appMountedRef.current || page !== "task" || !foreground || updates.forced || updates.prompt || AppState.currentState !== "active"
            || latest.status !== "connected" || latest.selectedId !== source || latest.taskSource?.kind === "joined"
            || !cardSourceKey || client.taskHeaderSourceKey() !== cardSourceKey || latest.activeProfileId !== state.activeProfileId
            || !latest.owner?.sessions.some(row => row.sessionId === source)) return false;
          if (target.kind === "settings") return taskSettings?.open(value) === true;
          if (target.kind === "groupMessage") return latest.node?.serverId === target.link.serverId && openConversation(value, authorized);
          const link = mobileCardTaskLink(target, latest.activeProfileId, latest.saved);
          return link !== undefined && openConversation(link, authorized);
        }}>
      <MobileExtensionMailReaderProvider ownerKey={JSON.stringify([state.activeProfileId, state.origin, state.node?.serverId, state.status, state.selectedId, page, foreground])}
        sessionId={page === "task" && foreground ? state.selectedId : undefined} bind={sessionId => client.extensionCardApi(sessionId)} colors={{ ...colors, dark }} locale={locale.effectiveLocale}>
      <MobileExtensionCardsProvider ownerKey={JSON.stringify([state.activeProfileId, state.origin, state.node?.serverId, state.status, state.selectedId,
        cardSourceKey])} bind={sessionId => client.extensionCardApi(sessionId)}
        openSession={(source, target) => {
          const latest = client.state;
          if (!appMountedRef.current || page !== "task" || !foreground || updates.forced || AppState.currentState !== "active"
            || latest.status !== "connected" || latest.selectedId !== source || latest.taskSource?.kind === "joined"
            || !cardSourceKey || client.taskHeaderSourceKey() !== cardSourceKey || latest.activeProfileId !== state.activeProfileId) return false;
          const link = mobileCardTaskLink(target, latest.activeProfileId, latest.saved);
          return link !== undefined && offerNativeUrl(link);
        }}>
      <View style={[styles.root, { backgroundColor: colors.background }]}>
        {activeWallpaper && <MobileWallpaperBackdrop file={activeWallpaper} dynamic={foreground && wallpaper.mode === "dynamic"}
          fill={colors.background} dark={dark} appearance={wallpaper.appearance} />}
        {Platform.OS === "android" && <StatusBar style={dark ? "light" : "dark"} />}
        <MobileTaskActivityBanner />
        {updates.forced ? <SafeAreaView style={styles.fill} edges={["top", "left", "right", "bottom"]}>
          <MobileForcedUpdateGate colors={colors} locale={locale.effectiveLocale} state={updates}
            foreground={foreground} actions={mobileUpdateActions} />
        </SafeAreaView> : <>
        <View style={styles.fill} accessibilityElementsHidden={homeDrawerMounted || Boolean(updates.prompt)}
          importantForAccessibility={homeDrawerMounted || updates.prompt ? "no-hide-descendants" : "auto"}>
          {state.status === "starting" || theme.status === "loading" || locale.status === "loading"
            || updates.startup === "checking" ? <SafeAreaView style={styles.fill} edges={["top", "left", "right", "bottom"]}>
            <StartupLoading colors={colors} dark={dark} locale={locale.effectiveLocale} />
          </SafeAreaView> :
            deviceReview ? <SafeAreaView style={styles.fill} edges={["top", "left", "right", "bottom"]}><MobileDeviceAuthorizationReview
              key={deviceReview.requestId} client={client} state={state} review={deviceReview} colors={colors} locale={locale.effectiveLocale} foreground={foreground}
              onClose={() => { setDeviceReview(undefined); setPage(state.activeProfileId ? 'home' : 'connection'); }} /></SafeAreaView> :
            mobileConnectionStageRequired(state.activeProfileId, page) ? <ConnectionScreen {...common} dark={dark}
              invitationLink={deviceInvitation}
              onBack={connectionRequired ? undefined : () => { setDeviceInvitation(undefined); client.cancel(); setPage(connectionReturn); }}
              onConnected={() => { setDeviceInvitation(undefined); setPage(connectionReturn); }} /> :
            <SafeAreaView style={styles.fill} edges={["top", "left", "right", "bottom"]}>
              {page === "new" ? <NewTaskScreen {...common} showIncomingShareEmpty={incomingShareRequestRevision > 0}
                voiceSurfaceActive={foreground && !updates.prompt && !updates.forced}
                shortcutLaunch={shortcutNewTaskLaunch}
                onShortcutLaunchConsumed={consumeShortcutNewTaskLaunch}
                onBack={() => {
                  openedIncomingShareRef.current = mobileIncomingShare.snapshot.batch
                    ? `${mobileIncomingShare.snapshot.batch.batchId}\u001f0` : undefined;
                  setIncomingShareRequestRevision(0);
                  setPage("home");
                }} onCreated={() => {
                  const nextBatch = mobileIncomingShare.snapshot.batch;
                  openedIncomingShareRef.current = nextBatch
                    ? `${nextBatch.batchId}\u001f${incomingShareRequestRevision}`
                    : `empty\u001f${incomingShareRequestRevision}`;
                  setPage("task");
                }}
                onImportedExistingTask={() => {
                  const nextBatch = mobileIncomingShare.snapshot.batch;
                  openedIncomingShareRef.current = nextBatch
                    ? `${nextBatch.batchId}\u001f${incomingShareRequestRevision}`
                    : `empty\u001f${incomingShareRequestRevision}`;
                  setFocusTaskComposer(true);
                  setPage("task");
                }}
                onImportedPartnerGroup={(groupId, network) => {
                  const nextBatch = mobileIncomingShare.snapshot.batch;
                  openedIncomingShareRef.current = nextBatch
                    ? `${nextBatch.batchId}\u001f${incomingShareRequestRevision}`
                    : `empty\u001f${incomingShareRequestRevision}`;
                  if (network) {
                    setIncomingNetworkId(groupId);
                    setPage("partner-network");
                    return;
                  }
                  const source = client.partnerRosterSources().find(item => item.current);
                  const groupApi = client.partnerGroupApi();
                  const receiptScope = client.partnerGroupReceiptScope();
                  if (source && groupApi && receiptScope) {
                    setNativeIntentGroupSelection({
                      sourceKey: source.key,
                      receiptScope,
                      ownerKey: groupApi.ownerKey,
                      profileId: source.profile.profileId,
                      groupId
                    });
                  }
                  setPage("partner-directory");
                }} /> :
                page === "task" ? <MobileTaskSettingsLink.Provider value={taskSettings}>
                  <MobileConversationLinksProvider client={client} state={state} locale={locale.effectiveLocale} navigate={openConversation}
                    sourceKey={foreground && !updates.forced && !updates.prompt && !remoteDesktopEntry ? cardSourceKey : undefined}>
                  <TaskScreen {...common} voiceSurfaceActive={foreground && !updates.prompt && !updates.forced}
                  allowScreenPresentation={!updates.prompt && !updates.forced}
                  readingPosition={homeReadingPosition} onReadingPositionHandled={handleReadingPosition}
                  onTaskSharing={() => {
                    setSharingSessionId(state.taskSource?.kind === "joined" ? undefined : state.selectedId);
                    setSharingLeaveJoinId(state.taskSource?.kind === "joined" ? state.taskSource.joined.joinId : undefined);
                    setPage("task-sharing");
                  }}
                  homeNavigation={{ viewState: homeViewState, onViewStateChange: setHomeViewState, scrollOffsets: homeScrollOffsets.current, incomingShare,
                    menuButtonRef: homeMenuButtonRef, searchFocusRequest: homeSearchFocusRequest,
                    onSearchFocus: () => setHomeSearchFocusRequest((value) => value + 1),
                    onNavigated: match => {
                      setTaskPath(undefined);
                      retireNativeIntentHistory();
                      focusHomeSearchMatch(match);
                      setFocusTaskComposer(false);
                      setPartnerSettingsEntry(undefined);
                    },
                    onMenu: () => { pendingHomeMenuActionRef.current = undefined; setMenuOpen(true); },
                    onOpenShare: () => setPage("new"), onPartners: entry => { setHomePartnerEntry(entry); setPage("partner-directory"); }, registerNavigation: registerTaskHomeNavigation }}
                  onWallpaperFocus={partnerWallpapers.supported ? setPartnerFocus : undefined}
                  partnerSettingsEntry={partnerSettingsEntry} onPartnerSettingsEntryConsumed={() => setPartnerSettingsEntry(undefined)}
                  onTaskLinkBack={backLink ? () => { visitLink(backLink); } : undefined}
                  onBack={() => { setNativeIntentMessageFocus(undefined); setPage("home"); }}
                  onHome={() => { setNativeIntentMessageFocus(undefined); setPage("home"); }}
                  onNew={() => { setNativeIntentMessageFocus(undefined); setPage("new"); }}
                  onFiles={(source) => { setFilesInitialSource(source); setNativeIntentMessageFocus(undefined); setFocusTaskComposer(false); setPage("files"); }}
                  onOpenPartnerThread={(preview) => {
                    if (state.selectedId === undefined || state.status !== "connected") return;
                    setPartnerReturnPage("task");
                    void client.openPartnerPrivateFromSession(state.selectedId, preview.threadId, preview.targetPartnerId);
                    setPage("partners");
                  }}
                  focusComposer={focusTaskComposer} onComposerFocused={handleComposerFocused}
                  onOpenDerivationOrigin={openDerivationOrigin}
                  onRemoteDesktop={(targetDeviceId, inputWindow) => openRemoteDesktop("task", targetDeviceId, inputWindow)}
                  onMessageFocusConsumed={(focus) => setNativeIntentMessageFocus((current) => current === focus ? undefined : current)}
                  messageFocus={nativeIntentMessageFocus?.homeSourceKey === undefined || nativeIntentMessageFocus.homeSourceKey === homeSourceKey
                    ? nativeIntentMessageFocus : undefined} /></MobileConversationLinksProvider></MobileTaskSettingsLink.Provider> :
                page === "remote-desktop" && remoteDesktopEntry ? <View style={styles.fill} /> :
                page === "files" ? <FilesScreen {...common} initialSource={filesInitialSource} onBack={returnFromFiles}
                  onAdded={() => {
                    setFocusTaskComposer(true);
                    setPage("task");
                  }} /> :
                page === "automations" ? <MobileAutomationsScreen colors={colors} state={state} client={client}
                  locale={locale.effectiveLocale}
                  onBack={() => setPage("home")} onOpenTask={() => setPage("task")} /> :
                page === "extensions" ? <MobileExtensionsScreen colors={colors}
                  locale={locale.effectiveLocale} transport={client.extensionCatalogTransport()} computers={client.extensionComputers()}
                  onConnectComputer={foreground && !updates.forced && !updates.prompt ? () => {
                    client.setConnectionMode("saved");
                    setPage("connection", "extensions");
                  } : undefined}
                  onBack={() => setPage("home")}
                  onOpenNewTask={() => setPage("new")}
                  onOpenTask={() => {
                    setFocusTaskComposer(true);
                    setPage("task");
                  }} /> :
                page === "partner-network" ? <MobilePartnerNetworkScreen key={client.partnerNetworkPresentationKey() ?? "offline"} api={client.partnerNetworkApi()}
                  pinScope={client.partnerRosterSources().find(source => source.current)?.key}
                  onOpenTask={async (id, owner, signal) => {
                    if (signal.aborted || client.partnerNetworkApi()?.ownerKey !== owner) return;
                    await client.select(id, signal);
                    if (!signal.aborted && client.partnerNetworkApi()?.ownerKey === owner && client.state.selectedId === id) setPage("task");
                  }}
                  initialHomeGroup={homeNetwork} onHomeGroupOpened={() => setHomeNetwork(undefined)}
                  notification={networkNotice} onNotificationOpened={() => setNetworkNotice(undefined)}
                  initialShareId={incomingNetworkId} incomingDraftStore={groupDraftStore} onShareOpened={() => setIncomingNetworkId(undefined)}
                  directory={client.partnerDirectoryTransport()} colors={colors} locale={locale.effectiveLocale} foreground={foreground}
                  storage={mobilePlainStorage} onBack={() => { setIncomingNetworkId(undefined); setPage("partner-directory"); }} /> :
                page === "partner-identities" ? <MobilePartnerIdentityScreen key={client.partnerIdentityApi()?.ownerKey ?? "offline"} api={client.partnerIdentityApi()} directory={client.partnerDirectoryTransport()} colors={colors} locale={locale.effectiveLocale} onBack={() => setPage("partner-directory")} onOpen={async joined => { await client.openJoinedTask(joined); setPage("task"); }} /> :
                page === "partner-directory" ? <MobilePartnerDirectoryScreen colors={colors}
                  onOpenConversations={() => setPage("partner-network")}
                  onOpenNetworkSource={async (source, id, signal) => {
                    const selection = await client.openHomeNetworkGroup(source, id, signal);
                    signal.throwIfAborted();
                    if (client.partnerNetworkApi()?.ownerKey !== selection.ownerKey) throw new Error("The group owner changed.");
                    setHomeNetwork(selection);
                    setPage("partner-network");
                  }}
                  onOpenIdentities={() => setPage("partner-identities")}
                  roster={partnerRoster} rosterActive={foreground}
                  initialHomeEntry={homePartnerEntry} onHomeEntryConsumed={() => setHomePartnerEntry(undefined)}
                  groupRoster={partnerGroupRoster} groupApi={client.partnerGroupApi()} groupAttachments={client.partnerGroupAttachmentTransport()}
                  incomingDraftStore={groupDraftStore}
                  groupCreationStorage={mobilePlainStorage} groupReceiptScope={client.partnerGroupReceiptScope()}
                  groupSourceKey={client.partnerRosterSources().find(source => source.current)?.key}
                  initialGroupSelection={nativeIntentGroupSelection} onGroupOpened={() => setNativeIntentGroupSelection(undefined)}
                  groupSourceClaimCurrent={selection => client.partnerGroupSourceClaimCurrent(selection)}
                  groupSourceClaimRetained={selection => client.partnerGroupSourceClaimRetained(selection)}
                  onOpenGroupSource={(source, groupId, signal) => client.openPartnerGroupRosterSource(source.profile.profileId, groupId, signal, source.key)}
                  readOfflineConversation={(source, row, signal) => client.readPartnerOfflineConversation(source, row, signal)}
                  onOpenSourceInitialization={(source, partner, signal) => client.openPartnerRosterInitializationSource(source.profile.profileId, partner, signal)}
                  onOpenSourceTask={async (source, partner, task, signal) => {
                    await client.openPartnerRosterTaskSource(source, partner, task, signal);
                    signal.throwIfAborted();
                    setPartnerSettingsEntry(undefined);
                    setPage("task");
                  }}
                  onOpenSource={async (source, partner, mode, signal) => {
                    const result = await client.openPartnerRosterSource(source.profile.profileId, partner, signal, mode);
                    signal.throwIfAborted();
                    setPartnerSettingsEntry(mode === "settings" ? { profileId: source.profile.profileId,
                      sessionId: result.sessionId, partnerId: partner.partnerId } : undefined);
                    setPage("task");
                  }}
                  locale={locale.effectiveLocale} transport={client.partnerDirectoryTransport()}
                  observation={client.partnerDirectoryObservation()}
                  workingTransport={client.partnerWorkingTransport()}
                  initializationTransport={client.partnerInitializationTransport()}
                  deletionTransport={client.partnerDeletionTransport()}
                  restartTransport={client.partnerRestartTransport()}
                  resumeFactory={partner => client.partnerResumeEditor(partner)}
                  memoryFactory={partner => client.partnerMemoryEditor(partner)}
                  creationTransport={client.partnerCreationTransport()}
                  importFactory={() => client.partnerImportEditor(mobilePlainStorage)}
                  onBack={() => setPage("home")} onOpenTask={() => setPage("task")} /> :
                page === "partner-resources" ? <MobilePartnerResourcesScreen colors={colors}
                  locale={locale.effectiveLocale} transport={client.partnerResourceTransport()}
                  onBack={() => setPage("home")} onOpenTask={() => setPage("task")} /> :
                page === "partners" ? <MobilePartnersScreen key={client.partnerDirectoryTransport()?.ownerKey ?? state.activeProfileId ?? "offline"}
                  colors={colors} locale={locale.effectiveLocale}
                  view={state.partnerPrivate}
                  onBack={() => {
                    client.closePartnerPrivate();
                    setPage(partnerReturnPage === "task" && state.selectedId !== undefined ? "task" : "home");
                  }}
                  onOpenPartner={(partnerId) => { void client.selectPartnerPrivatePartner(partnerId); }}
                  onClosePartner={() => client.closePartnerPrivatePartner()}
                  onOpenThread={(partnerId, threadId) => { void client.openPartnerPrivateThread(partnerId, threadId); }}
                  onCloseThread={() => client.closePartnerPrivateThread()}
                  onRefresh={() => client.refreshPartnerPrivate()}
                  onDetailVisible={(partnerId, threadId, throughSequence) => {
                    if (!foreground || updates.prompt || updates.forced || page !== "partners") return;
                    void client.markPartnerPrivateVisible(partnerId, threadId, throughSequence);
                  }} /> :
                page === "task-sharing" ? <MobileTaskSharingScreen {...common} client={client} foreground={foreground} storage={mobilePlainStorage}
                  invitation={taskInvitation} onInvitationConsumed={consumeTaskInvitation} initialSessionId={sharingSessionId}
                  leaveJoinId={sharingLeaveJoinId} onLeavePromptConsumed={() => setSharingLeaveJoinId(undefined)}
                  onBack={() => { setSharingSessionId(undefined); void client.select().then(() => setPage("settings")); }} onOpenTask={() => setPage("task")} /> :
                page === "settings" ? <MobileSettingsScreen colors={colors} state={state} foreground={foreground} wallpaper={mobileWallpaper}
                  onTaskSharing={() => { setSharingSessionId(undefined); setPage("task-sharing"); }}
                  onOpenSession={() => setPage("task")}
                  theme={theme} locale={locale} diagnostics={diagnostics} voiceDictionary={voiceDictionary}
                  readOnlyDictionary={readOnlyDictionary}
                  updates={updates} updateActions={mobileUpdateActions} push={push} client={client}
                  onThemeChange={(preference) => mobileThemePreferences.setPreference(preference)}
                  onLocaleChange={(preference) => mobileLocalePreferences.setPreference(preference)}
                  onPushEnabledChange={(enabled) => mobilePush.setEnabled(enabled)}
                  onPushBackgroundModeChange={(mode) => mobilePush.setBackgroundMode(mode)}
                  onPushPreviewEnabledChange={(enabled, source) => mobilePush.setPreviewEnabled(enabled, source)}
                  onDiagnosticsEnabledChange={(enabled) => mobileDiagnostics.setEnabled(enabled)}
                  onDiagnosticsClear={() => mobileDiagnostics.clear()}
                  onDiagnosticsExport={() => mobileDiagnostics.export({
                    appVersion: Constants.expoConfig?.version || "unknown",
                    platform: Platform.OS === "android" || Platform.OS === "ios" ? Platform.OS : "unknown"
                  })}
                  onVoiceDictionaryRetry={() => mobileVoicePreferences.retryHydrate()}
                  onVoiceDictionaryReset={() => mobileVoicePreferences.reset()}
                  onVoiceInstructionsChange={(value) => mobileVoicePreferences.setRefinementInstructions(value)}
                  onVoiceAutoLearningChange={(enabled) => mobileVoicePreferences.setAutoLearningEnabled(enabled)}
                  onVoiceRecognitionContextChange={(enabled, contextData) => mobileVoicePreferences.setRecognitionContext(enabled, contextData)}
                  voiceServiceTransport={foreground ? client.voiceInputSettingsTransport() : undefined}
                  onBack={() => setPage("home")} onConnections={() => setPage("connections")}
                  onDevices={() => setPage("devices")} /> :
                page === "connections" ? <ConnectionsScreen {...common} onBack={() => setPage("home")}
                  onSwitch={() => setPage("connection")} /> :
                page === "devices" ? <DevicesScreen {...common} wake={deviceWake} onBack={() => setPage("home")}
                  onDevice={(id) => { setDeviceId(id); setPage("device"); }} /> :
                page === "device" && deviceId ? <DeviceScreen {...common} wake={deviceWake} deviceId={deviceId} onBack={() => setPage("devices")}
                  onRemoteDesktop={() => openRemoteDesktop("device", deviceId)} onOpenTerminal={title => {
                    if (!terminalProfileKey || state.status !== "connected") return;
                    setDeviceTerminal({ deviceId, title, profile: terminalProfileKey }); setPage("device-terminal");
                  }} /> :
                page === "device-terminal" && currentDeviceTerminal ? <MobileDeviceTerminalScreen
                  key={JSON.stringify([currentDeviceTerminal.profile, currentDeviceTerminal.deviceId])}
                  client={client} state={state} targetDeviceId={currentDeviceTerminal.deviceId} title={currentDeviceTerminal.title}
                  colors={colors} chinese={locale.effectiveLocale === "zh-CN"} onBack={backFromDeviceTerminal} /> :
                <SessionsScreen {...common} onNew={() => setPage("new")} onSelect={match => { focusHomeSearchMatch(match, true); setPage("task"); }}
                  onPartners={entry => { setHomePartnerEntry(entry); setPage("partner-directory"); }}
                  viewState={homeViewState} onViewStateChange={setHomeViewState} scrollOffsets={homeScrollOffsets.current} foreground={foreground}
                  incomingShare={incomingShare} onOpenShare={() => setPage("new")}
                  menuButtonRef={homeMenuButtonRef} searchFocusRequest={homeSearchFocusRequest}
                  onMenu={() => { pendingHomeMenuActionRef.current = undefined; setMenuOpen(true); }} />}
            </SafeAreaView>}
        </View>
        {remoteDesktopEntry && <SafeAreaView style={[StyleSheet.absoluteFill,
          { backgroundColor: colors.background, opacity: page === "remote-desktop" ? 1 : 0 }]}
          edges={["top", "left", "right", "bottom"]} pointerEvents={page === "remote-desktop" ? "auto" : "none"}
          accessibilityElementsHidden={page !== "remote-desktop"}
          importantForAccessibility={page === "remote-desktop" ? "auto" : "no-hide-descendants"}>
          <MobileRemoteDesktopScreen
            transport={remoteDesktopTransport?.ownerKey === remoteDesktopEntry.ownerKey ? remoteDesktopTransport : undefined}
            preferredDeviceId={remoteDesktopEntry.preferredDeviceId} routeFocused={page === "remote-desktop"}
            settingsLink={remoteDesktopEntry.settingsLink}
            interactive={foreground && page === "remote-desktop"} foreground={remoteDesktopForeground}
            online={state.status === "connected"} colors={colors} locale={locale.effectiveLocale}
            registerLifecycle={registerRemoteDesktopLifecycle}
            onClose={closeRemoteDesktop} onRestore={restoreRemoteDesktop} onEnded={() => closeRemoteDesktop(false)} />
        </SafeAreaView>}
        {remoteDesktopEntry?.retained && page !== "remote-desktop" && <Pressable accessibilityRole="button"
          accessibilityLabel={mobileRemoteDesktopCopy(locale.effectiveLocale).returnToDesktop} onPress={restoreRemoteDesktop}
          style={{ position: "absolute", bottom: 24, right: 16, padding: 12, borderRadius: mobileRadius.panel,
            backgroundColor: colors.surface, borderColor: colors.border, borderWidth: StyleSheet.hairlineWidth }}>
          <Text style={{ color: colors.ink }}>{mobileRemoteDesktopCopy(locale.effectiveLocale).returnToDesktop}</Text>
        </Pressable>}
        {!updates.prompt && nativeIntentRecovery && <MobileNativeIntentNotice colors={colors} locale={locale.effectiveLocale}
          recovery={nativeIntentRecovery} onDismiss={() => setNativeIntentRecovery(undefined)} />}
        <HomeMenu visible={!updates.prompt && !connectionRequired && menuOpen} colors={colors} state={state}
          locale={locale.effectiveLocale}
          onClose={() => setMenuOpen(false)}
          onMountedChange={setHomeDrawerMounted}
          onClosed={() => {
            const action = pendingHomeMenuActionRef.current;
            pendingHomeMenuActionRef.current = undefined;
            if (action) action(); else focusNative(homeMenuButtonRef);
          }}
          onSearch={() => queueHomeMenuAction(() => setHomeSearchFocusRequest((value) => value + 1), { kind: "search" })}
          onAutomations={() => queueHomeMenuAction(() => setPage("automations"))}
          onExtensions={() => queueHomeMenuAction(() => setPage("extensions"))}
          onPartnerResources={() => queueHomeMenuAction(() => setPage("partner-resources"))}
          onPartners={() => queueHomeMenuAction(() => setPage("partner-directory"))}
          onPartnerChats={() => queueHomeMenuAction(() => {
            setPartnerReturnPage("home");
            void client.openPartnerDirectory();
            setPage("partners");
          })}
          onSwitch={() => queueHomeMenuAction(() => { client.setConnectionMode("saved"); setPage("connection"); })}
          onSettings={() => queueHomeMenuAction(() => setPage("settings"))}
          onDevices={() => queueHomeMenuAction(() => setPage("devices"))} />
        <MobileUpdatePrompt colors={colors} locale={locale.effectiveLocale} state={updates}
          actions={mobileUpdateActions} />
        </>}
        <MobileAndroidUpdateSheet colors={colors} locale={locale.effectiveLocale} />
      </View>
      </MobileExtensionCardsProvider></MobileExtensionMailReaderProvider></MobileMcpAppViewsProvider>
      </MobileTaskActivityProvider>
      </MobilePartnerVoiceSurface>
      </MobilePartnerAvatarProvider>
      </MobileNavigationFrame>
      </MobileAdaptiveWindowProvider>
    </SafeAreaProvider>
  );
}

type Colors = { canvas?: string; wallpaper?: MobileWallpaperSurfaces; background: string; surface: string; ink: string; muted: string; border: string; accent: string; negative: string; brandBackground: string; dark: boolean };
type ScreenProps = { colors: Colors; state: MobileClient["state"]; locale: MobileSupportedLocale };
export type TaskHomeNavigationPort = (intent: MobileHomeNavigationIntent, deferred?: boolean) => (() => Promise<void>) | undefined;
export interface TaskHomeNavigationProps {
  readonly viewState: MobileHomeViewState;
  readonly onViewStateChange: MobileHomeViewChange;
  readonly scrollOffsets?: Map<string, number>;
  readonly incomingShare: MobileIncomingShareSnapshot;
  readonly menuButtonRef: RefObject<View | null>;
  readonly searchFocusRequest: number;
  readonly onSearchFocus: () => void;
  readonly onMenu: () => void;
  readonly onOpenShare: () => void;
  readonly onPartners?: (entry: MobileHomePartnerEntry) => void;
  readonly onNavigated?: (match?: MobileHomeSearchMatch) => void;
  readonly registerNavigation?: (port: TaskHomeNavigationPort) => () => void;
}

function mobileHomeSourceKey(state: MobileClient["state"]): string {
  const profile = state.saved.find((candidate) => candidate.profileId === state.activeProfileId);
  return profile ? mobilePartnerRosterSourceKey(profile) : JSON.stringify([state.activeProfileId, state.origin, state.node?.serverId]);
}

function canOpenMobileNewTask(state: MobileClient["state"]): boolean {
  const { status, activeProfileId, owner, newTaskOutbox } = state;
  return status === "connected" || (status === "offline" && activeProfileId !== undefined
    && (owner?.targets.some(target => client.canQueueOfflineNewTask?.(target.targetId) === true) === true
      || newTaskOutbox?.some(item => item.profileId === activeProfileId) === true));
}

function currentHomeSearchMatch(state: MobileClient["state"], intent: Extract<MobileHomeNavigationIntent, { kind: "session" }>): MobileHomeSearchMatch | undefined {
  const match = intent.searchMatch;
  return state.status === "connected" && state.homeSearchStatus === "ready" && match?.eventId && match.sessionId === intent.sessionId
    && state.homeSearchMatches.includes(match) ? match : undefined;
}

function mobileHomeSectionLabels(locale: MobileSupportedLocale) {
  return {
    dialogue: mobileMessage(locale, "home.section.dialogue"),
    project: mobileMessage(locale, "home.section.project"),
    pinned: mobileMessage(locale, "home.section.pinned")
  };
}

function mobileDiagnosticAppState(value: string): "active" | "inactive" | "background" | "unknown" {
  return value === "active" || value === "inactive" || value === "background" ? value : "unknown";
}

function mobileComposerRichTheme(colors: Colors) {
  return {
    background: colors.surface,
    border: colors.border,
    chip: colors.brandBackground,
    focus: colors.accent,
    placeholder: colors.muted,
    text: colors.ink,
    textSecondary: colors.muted
  };
}

function ConnectionScreen({ state, locale, dark, onBack, onConnected, invitationLink }: ScreenProps & {
  dark: boolean; onBack?: () => void; onConnected: () => void; invitationLink?: string;
}) {
  useEffect(() => {
    if (state.busy || state.connectionAttemptError) return;
    if (state.connectionMode === "nearby") void client.refreshNearby();
    if (state.connectionMode === "saved") void client.refreshSaved();
  }, [state.connectionMode, state.busy, state.connectionAttemptError]);
  return <MobileSharedConnectionScreen client={client} state={state} locale={locale} dark={dark}
    invitationLink={invitationLink}
    defaultDeviceName={mobileDeviceNameSource(Constants.deviceName, Platform.OS).defaultDisplayName}
    onThemeChange={(preference) => mobileThemePreferences.setPreference(preference)}
    onBack={onBack} onConnected={onConnected} />;
}

export function SessionsScreen({ colors, state, locale, onNew, onSelect, onMenu, incomingShare, onOpenShare,
  menuButtonRef, searchFocusRequest, viewState, onViewStateChange, scrollOffsets, currentSessionId, runNavigation,
  foreground = AppState.currentState === "active", host = "home", newTaskInSystemBar = false, onPartners }: ScreenProps & {
  onNew: () => void; onSelect: (match?: MobileHomeSearchMatch) => void; onMenu: () => void;
  incomingShare: MobileIncomingShareSnapshot; onOpenShare: () => void;
  menuButtonRef: RefObject<View | null>; searchFocusRequest: number;
  viewState?: MobileHomeViewState; onViewStateChange?: MobileHomeViewChange;
  scrollOffsets?: Map<string, number>;
  currentSessionId?: string; runNavigation?: (intent: MobileHomeNavigationIntent) => void;
  foreground?: boolean; host?: "home" | "drawer" | "persistent";
  newTaskInSystemBar?: boolean;
  onPartners?: (entry: MobileHomePartnerEntry) => void;
}) {
  const activeCollaborationLeadSessionIds = useMobileActiveCollaborationLeads();
  const searchAtBottom = host === "home" && usesBottomMobileSearch(Platform.OS, Platform.Version);
  const homeKeyboard = useMobileKeyboardState();
  const { bottom: homeBottomInset } = useSafeAreaInsets();
  const [localViewState, setLocalViewState] = useState<MobileHomeViewState>({ search: "", statusFilter: "active" });
  const currentView = viewState ?? localViewState;
  const { search, statusFilter, searchSort = "relevance" } = currentView;
  const storedDisplay = currentView.display ?? DEFAULT_MOBILE_HOME_DISPLAY;
  const setViewState: MobileHomeViewChange = onViewStateChange ?? setLocalViewState;
  const setSearch = (search: string): void => setViewState({ ...currentView, search });
  const setSearchSort = (searchSort: MobileHomeSearchSort): void => setViewState({ ...currentView, searchSort });
  const [localError, setLocalError] = useState("");
  const [copyNotice, setCopyNotice] = useState("");
  const [copyBusy, setCopyBusy] = useState(false);
  const selectionOccurrence = useRef(0);
  const [optionsSession, setOptionsSession] = useState<Session>();
  const optionsSessionRef = useRef<Session | undefined>(undefined);
  const optionsGenerationRef = useRef(0);
  const copyGenerationRef = useRef(0);
  const copyInFlightRef = useRef(false);
  const mountedRef = useRef(true);
  const homeScopeKey = mobileHomeSourceKey(state);
  const offlineInboxAvailable = state.status === "offline" && client.canQueueOfflineInbox?.() === true;
  const pendingInbox = state.offlineInbox ? client.offlineInboxEntries?.() ?? [] : [];
  const attentionOwnerKey = state.owner?.sessions.some(session => session.attention?.unread || session.manualUnreadSupported)
    ? client.sessionAttentionOwnerKey() : undefined;
  const homeScopeRef = useRef(homeScopeKey);
  homeScopeRef.current = homeScopeKey;
  const [displaySource, setDisplaySource] = useState<string>();
  const [projectSettings, setProjectSettings] = useState<{ id: string; key: string }>();
  const projectCreation = useMobileProjectCreation(client, state.owner, { colors, locale });
  const currentSettings = projectSettings && client.projectPresentationKey(projectSettings.id) === projectSettings.key
    ? projectSettings : undefined;
  useEffect(() => {
    if (projectSettings && !currentSettings) setProjectSettings(undefined);
  }, [projectSettings, currentSettings]);
  const openProjectSettings = (id: string) => {
    const key = client.projectPresentationKey(id);
    if (key && client.projectApi(id) && homeScopeKey === mobileHomeSourceKey(client.state)) {
      setDisplaySource(undefined); setProjectSettings({ id, key });
    }
  };
  const [projectFolds, setProjectFolds] = useState<{ source: string; keys: ReadonlySet<string> }>();
  const [requestedProjectView, setRequestedProjectView] = useState<{
    source: string; projectId: string; statusFilter: MobileHomeStatusFilter;
  }>();
  const projectRoots = useMemo(() => registeredProjectWorkspaces(state.owner), [state.owner?.targets, state.owner?.workspaces]);
  const projectWorkspace = requestedProjectView?.source === homeScopeKey ? projectRoots.find(workspace =>
    workspace.kind === WorkspaceKind.USER_PROJECT && workspace.targetId === requestedProjectView.projectId) : undefined;
  const projectView = projectWorkspace === undefined ? undefined : requestedProjectView;
  const projectProfile = projectWorkspace && client.projectApi?.(projectWorkspace.targetId);
  const foldedProjectKeys = projectFolds?.source === homeScopeKey ? projectFolds.keys : undefined;
  const listStatusFilter = projectView?.statusFilter ?? statusFilter;
  const setStatusFilter = (statusFilter: MobileHomeStatusFilter): void => {
    if (projectView !== undefined) setRequestedProjectView({ ...projectView, statusFilter });
    else setViewState({ ...currentView, statusFilter, taskInbox: false }, true);
  };
  const closeProjectView = useCallback(() => setRequestedProjectView(undefined), []);
  const [filterNow, setFilterNow] = useState(Date.now);
  const [renameSession, setRenameSession] = useState<Session>();
  const [snoozeTask, setSnoozeTask] = useState<Session>();
  const [taskTagSessionId, setTaskTagSessionId] = useState<string>();
  const [renameDraft, setRenameDraft] = useState("");
  const searchRef = useRef<TextInput>(null);
  // The iOS bottom editor keeps its caret while the Home results and filters relayout.
  const [focusedSearch, setFocusedSearch] = useState<{ scope: string; initial: string }>();
  const nativeSearch = searchAtBottom && foreground && focusedSearch?.scope === homeScopeKey ? focusedSearch : undefined;
  const handledSearchFocus = useRef(0);
  const swipeRegistry = useMemo(() => createSwipeRowRegistry(), []);
  const normalizedSearch = projectView === undefined ? search.trim() : "";
  const taskInboxShown = currentView.taskInbox === true && projectView === undefined && normalizedSearch === "";
  const display = useMemo(() => mobileHomeDisplayForMode(storedDisplay, taskInboxShown), [storedDisplay, taskInboxShown]);
  const displayScope = JSON.stringify([homeScopeKey, taskInboxShown]);
  const activeDisplay = useRef<string | undefined>(undefined);
  activeDisplay.current = foreground && !normalizedSearch && projectView === undefined ? displayScope : undefined;
  const searchScope = normalizedSearch ? homeScopeKey : undefined;
  const activeSearchScope = useRef<string | undefined>(undefined);
  activeSearchScope.current = foreground ? searchScope : undefined;
  const [searchOptions, setSearchOptions] = useState<{ source: string; display: MobileHomeDisplayPreferences; open: boolean }>();
  const searchDisplay = searchOptions && searchOptions.source === searchScope ? searchOptions.display : DEFAULT_MOBILE_HOME_DISPLAY;
  const pageCatalog = foreground && !taskInboxShown && !projectView && state.status === "connected" && state.taskSource?.kind !== "joined"
    ? state.owner?.extensionCatalog : undefined;
  const taskPages = useMobileExtensionTaskPages({ colors, locale, catalog: pageCatalog, profileScope: homeScopeKey,
    transport: pageCatalog?.entries.some(entry => entry.hostUi?.supportsTaskPages && entry.enabled)
      ? client.extensionCatalogTransport() : undefined,
    search: normalizedSearch, sort: searchSort, display: normalizedSearch ? searchDisplay : display,
    status: listStatusFilter, now: filterNow });
  const searchFilterCount = mobileHomeFilterCount(searchDisplay);
  const activityFilter = normalizedSearch ? searchDisplay.lastActivity : display.lastActivity;
  useEffect(() => {
    setSearchOptions(current => current?.source !== searchScope ? undefined
      : current?.open && !foreground ? { ...current, open: false } : current);
  }, [foreground, searchScope]);
  const listRef = useRef<SectionList<MobileHomeSessionItem, MobileHomeSection>>(null);
  const scrollKey = JSON.stringify(projectView === undefined ? [homeScopeKey, host, taskInboxShown ? "task-inbox" : statusFilter]
    : [homeScopeKey, host, projectView.statusFilter, projectView.projectId]);
  const listScroll = useMemo(() => ({
    pendingOffset: scrollOffsets?.get(scrollKey) ?? 0,
    contentHeight: 0,
    viewportHeight: 0
  }), [scrollKey, scrollOffsets]);
  const recordListScroll = foreground && normalizedSearch === "" && state.owner !== undefined;
  const latestListScroll = useRef({ list: listScroll, enabled: recordListScroll });
  latestListScroll.current = { list: listScroll, enabled: recordListScroll };
  const restoreListScroll = useCallback(() => {
    if (!mountedRef.current || latestListScroll.current.list !== listScroll || !recordListScroll || !latestListScroll.current.enabled
      || listScroll.pendingOffset <= 0 || listScroll.viewportHeight <= 0
      || listScroll.contentHeight < listScroll.pendingOffset + listScroll.viewportHeight) return;
    const responder = listRef.current?.getScrollResponder();
    if (!responder) return;
    const offset = listScroll.pendingOffset;
    listScroll.pendingOffset = 0;
    responder.scrollTo({ y: offset, animated: false });
  }, [listScroll, recordListScroll]);
  const currentSearch = state.homeSearchQuery === normalizedSearch && state.homeSearchFilter === statusFilter;
  const searchPending = foreground && (state.status === "connected" || state.status === "offline") && normalizedSearch !== ""
    && (!currentSearch || state.homeSearchStatus === "idle" || state.homeSearchStatus === "searching");
  const currentMessageMatches = useMemo(() => new Map<string, MobileHomeSearchMatch>(
    state.homeSearchStatus === "ready" && currentSearch
      ? state.homeSearchMatches.map(match => [match.sessionId, match] as const) : []
  ), [currentSearch, state.homeSearchMatches, state.homeSearchStatus]);
  const listSnapshot = useMemo(() => {
    const snapshot = offlineInboxAvailable ? client.offlineInboxProjection() : state.owner;
    return client.viewedTaskAttentionProjection?.(snapshot) ?? snapshot;
  }, [client, offlineInboxAvailable, state.activeProfileId, state.offlineInbox, state.owner, state.status, state.viewedTaskAttention]);
  const [partnerTasks, setPartnerTasks] = useState<{ source: string; rows: readonly PartnerGlanceRow[] }>();
  const onVisiblePartnerTasks = useCallback((rows: readonly PartnerGlanceRow[]) => {
    if (homeScopeRef.current === homeScopeKey) setPartnerTasks(current => rows.length ? { source: homeScopeKey, rows }
      : current?.source === homeScopeKey ? undefined : current);
  }, [homeScopeKey]);
  const nestedPartnerTasks = foreground && onPartners && state.status === "connected" && projectView === undefined
    && !normalizedSearch && !taskInboxShown && statusFilter !== "archived" && partnerTasks?.source === homeScopeKey ? partnerTasks.rows : undefined;
  const sections = useMemo(() => buildMobileHomeSections({
    snapshot: listSnapshot, profileScope: homeScopeKey,
    statusFilter: listStatusFilter,
    query: projectView === undefined ? search : "",
    searchSort,
    searchDisplay,
    display: projectView === undefined ? display : { ...DEFAULT_MOBILE_HOME_DISPLAY, sortBy: display.sortBy },
    projectId: projectView?.projectId,
    now: filterNow,
    messageSessionIds: new Set(currentMessageMatches.keys()),
    activeCollaborationLeadSessionIds,
    nestedPartnerTasks,
    inboxLabels: taskInboxShown ? {
      inbox: mobileMessage(locale, "taskInbox.inbox"), working: mobileMessage(locale, "taskInbox.working"),
      snoozed: mobileMessage(locale, "taskInbox.snoozed"), archived: mobileMessage(locale, "taskInbox.processed")
    } : undefined,
    labels: mobileHomeSectionLabels(locale)
  }), [activeCollaborationLeadSessionIds, currentMessageMatches, display, filterNow, homeScopeKey, listSnapshot, listStatusFilter, locale,
    nestedPartnerTasks, projectView, search, searchDisplay, searchSort, taskInboxShown]);
  const clearScope = taskInboxShown && foreground && state.status === "connected" && state.owner && !state.error
    && state.offlineSnapshotAt === undefined && !hasMobileHomeDisplayFilters(display) ? JSON.stringify([homeScopeKey, state.owner.generation.toString()]) : undefined;
  const [clearedInbox, setClearedInbox] = useState<MobileInboxClear>();
  const pairedDraftPresenceKey = foreground ? client.pairedDraftPresenceOwnerKey?.() : undefined;
  const [pairedDraftSessionIds, setPairedDraftSessionIds] = useState<ReadonlySet<string> | undefined>();
  useEffect(() => {
    if (!pairedDraftPresenceKey || !client.watchPairedDraftPresence) {
      setPairedDraftSessionIds(undefined);
      return;
    }
    const lifetime = new AbortController();
    const stop = client.watchPairedDraftPresence((presence) => {
      if (!lifetime.signal.aborted) setPairedDraftSessionIds(presence.sessionIds);
    }, lifetime.signal);
    return () => {
      lifetime.abort();
      stop?.();
    };
  }, [client, pairedDraftPresenceKey]);
  const inboxClear = useMemo(() => clearScope ? new MobileInboxClear(setClearedInbox) : undefined, [clearScope]);
  const pendingInboxIds = useMemo(() => sections.find(section => section.kind === "taskInbox" && section.key === "inbox")?.items.map(item => item.session.sessionId) ?? [], [sections]);
  useLayoutEffect(() => { inboxClear?.observe(pendingInboxIds); }, [inboxClear, pendingInboxIds]);
  useLayoutEffect(() => () => inboxClear?.reset(), [inboxClear]);
  useEffect(() => {
    if (!clearedInbox) return;
    const timer = setTimeout(() => setClearedInbox(undefined), 2500);
    return () => clearTimeout(timer);
  }, [clearedInbox]);
  const pendingProjectInteractions = useMemo(() => new Set(state.owner?.interactions
    .filter(interaction => interaction.state === InteractionState.PENDING).map(interaction => interaction.sessionId)), [state.owner?.interactions]);
  const hasLongProjectPreview = projectView === undefined && sections.some(section => section.kind === "project" && section.items.length > MOBILE_HOME_PROJECT_PREVIEW_LIMIT);
  const listSections = useMemo(() => sections.map(section => ({ ...section, data: section.kind !== "project" || projectView !== undefined
    ? section.items : foldedProjectKeys?.has(section.key) ? [] : previewMobileHomeProject(section.items, pendingProjectInteractions, filterNow)
  })), [filterNow, foldedProjectKeys, pendingProjectInteractions, projectView, sections]);
  const visibleProjectKeys = useMemo(() => sections.filter(section => section.kind === "project").map(section => section.key), [sections]);
  const projectOrder = (next: readonly string[]): readonly string[] => mergeMobileHomeProjectOrder(display.manualProjectOrder,
    projectRoots.filter(workspace => workspace.kind === WorkspaceKind.USER_PROJECT).map(workspace => `project:${workspace.targetId}`), next);
  const applyHomeDisplay = (next: MobileHomeDisplayPreferences): void => {
    if (activeDisplay.current !== displayScope || homeScopeKey !== mobileHomeSourceKey(client.state)) return;
    setViewState({ ...currentView, display: withMobileHomeDisplayForMode(storedDisplay, taskInboxShown, next) }, false, true);
  };
  const reorderEnabled = foreground && projectView === undefined && !taskInboxShown && !normalizedSearch && display.projectOrder === "manual"
    && (state.status === "connected" || state.status === "offline") && visibleProjectKeys.length > 1;
  const reorderProjects = useMobileHomeProjectReorder({ enabled: reorderEnabled,
    scope: JSON.stringify([scrollKey, visibleProjectKeys]), visibleKeys: visibleProjectKeys,
    viewport: () => listRef.current?.getScrollResponder()?.getNativeScrollRef?.(),
    onReorder: next => applyHomeDisplay({ ...display, manualProjectOrder: projectOrder(next) })
  });

  useEffect(() => { restoreListScroll(); }, [listSections, restoreListScroll]);
  useEffect(() => {
    if (!foreground || (activityFilter === "all" && !hasLongProjectPreview)) return;
    setFilterNow(Date.now());
    const timer = setInterval(() => setFilterNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [activityFilter, foreground, hasLongProjectPreview]);
  useEffect(() => {
    if (foreground) setFilterNow(Date.now());
  }, [foreground, state.owner?.sessions]);
  useEffect(() => {
    if (!foreground) return;
    const next = state.owner?.sessions.reduce((earliest, session) =>
      Math.min(earliest, mobileTaskInboxWakeAt(session, filterNow)), Infinity) ?? Infinity;
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => setFilterNow(Date.now()), Math.max(1, Math.min(next - Date.now(), 2_147_483_647)));
    return () => clearTimeout(timer);
  }, [filterNow, foreground, state.owner?.sessions]);
  useEffect(() => { setDisplaySource(undefined); closeProjectView(); }, [closeProjectView, homeScopeKey]);
  useEffect(() => {
    if (searchFocusRequest <= handledSearchFocus.current) return;
    if (projectView !== undefined) { closeProjectView(); return; }
    handledSearchFocus.current = searchFocusRequest;
    searchRef.current?.focus();
  }, [closeProjectView, projectView, searchFocusRequest]);
  useEffect(() => {
    if (Platform.OS !== "android" || !foreground || projectView === undefined) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => { closeProjectView(); return true; });
    return () => subscription.remove();
  }, [closeProjectView, foreground, projectView]);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copyGenerationRef.current += 1;
      optionsGenerationRef.current += 1;
      optionsSessionRef.current = undefined;
    };
  }, []);
  useEffect(() => {
    copyGenerationRef.current += 1;
    setCopyNotice("");
  }, [homeScopeKey]);
  useEffect(() => {
    if (!foreground) return;
    if (!normalizedSearch) {
      void client.searchHome("", statusFilter);
      return;
    }
    const parsed = parseConversationSearchQuery(normalizedSearch);
    if (parsed.explicit && parsed.terms.length === 0) {
      void client.searchHome(normalizedSearch, statusFilter);
      return;
    }
    const timer = setTimeout(() => { void client.searchHome(normalizedSearch, statusFilter); }, 180);
    return () => clearTimeout(timer);
  }, [foreground, normalizedSearch, homeScopeKey, state.status, state.owner?.generation, state.owner?.revision?.value,
    state.owner?.resumeCursor?.sequence, statusFilter]);

  const navigate = (intent: MobileHomeNavigationIntent): void => {
    if (!foreground || !mountedRef.current || AppState.currentState !== "active"
      || mobileHomeSourceKey(client.state) !== homeScopeKey
      || (intent.kind === "new-task" && !canOpenMobileNewTask(client.state))) return;
    if (runNavigation) { runNavigation(intent); return; }
    if (intent.kind === "session") {
      setLocalError("");
      const sourceKey = homeScopeKey;
      const generation = client.state.owner?.generation;
      const match = currentHomeSearchMatch(client.state, intent);
      const occurrence = ++selectionOccurrence.current;
      const current = () => mountedRef.current && selectionOccurrence.current === occurrence && homeScopeRef.current === sourceKey
        && mobileHomeSourceKey(client.state) === sourceKey && AppState.currentState === "active";
      void client.select(intent.sessionId).then(() => {
        if (current() && client.state.selectedId === intent.sessionId) onSelect(client.state.owner?.generation === generation ? match : undefined);
      }).catch((error) => { if (current()) setLocalError(errorText(error, locale)); });
    } else if (intent.kind === "new-task") onNew();
    else if (intent.kind === "incoming-share") onOpenShare();
    else if (intent.kind === "menu") onMenu();
    else if (intent.kind === "page") intent.action();
  };

  const runMutation = (action: () => Promise<boolean>, allowOffline = false): void => {
    if (!foreground || !mountedRef.current || AppState.currentState !== "active"
      || homeScopeRef.current !== homeScopeKey || state.status !== "connected" && !(allowOffline && offlineInboxAvailable)) return;
    setLocalError("");
    void action().catch(error => { if (mountedRef.current && homeScopeRef.current === homeScopeKey) setLocalError(errorText(error, locale)); });
  };
  const copySessionLink = async (session: Session): Promise<void> => {
    if (!foreground || !mountedRef.current || AppState.currentState !== "active" || homeScopeRef.current !== homeScopeKey) return;
    if (copyInFlightRef.current || mobileCopyLinks.busy) {
      setLocalError(mobileMessage(locale, "actions.copyLinkBusy"));
      return;
    }
    const authority = claimMobileCopyLinkAuthority(projectMobileNativeIntentSnapshot(client.state), {
      sessionId: session.sessionId,
      requiresSelectedSession: false
    });
    if (!authority) {
      setLocalError(mobileMessage(locale, "actions.copyLinkFailed"));
      return;
    }
    const request = ++copyGenerationRef.current;
    copyInFlightRef.current = true;
    setCopyBusy(true);
    setCopyNotice("");
    setLocalError("");
    try {
      if (authority.serverId === undefined) throw new Error("The task source is unavailable.");
      const result = await mobileCopyLinks.copy(buildMobileTaskDeepLink(authority.sessionId, authority.serverId));
      if (!mountedRef.current || copyGenerationRef.current !== request) return;
      if (!mobileCopyLinkAuthorityMatches(authority, projectMobileNativeIntentSnapshot(client.state))) return;
      if (result === "busy") setLocalError(mobileMessage(locale, "actions.copyLinkBusy"));
      else setCopyNotice(mobileMessage(locale, "actions.taskLinkCopied"));
    } catch {
      if (mountedRef.current && copyGenerationRef.current === request) {
        setLocalError(mobileMessage(locale, "actions.copyLinkFailed"));
      }
    } finally {
      copyInFlightRef.current = false;
      if (mountedRef.current) setCopyBusy(false);
    }
  };
  const taskActionCurrent = () => foreground && mountedRef.current && AppState.currentState === "active"
    && homeScopeRef.current === homeScopeKey && mobileHomeSourceKey(client.state) === homeScopeKey;
  const togglePin = (session: Session): void => runMutation(() => client.setSessionPinned(session.sessionId, !session.pinned,
    taskActionFeedback("selection", taskActionCurrent).confirm));
  const inboxReadSource = offlineInboxAvailable || listSnapshot?.schedules.length ? client.inboxReadSourceKey() : undefined;
  const inboxRead = (session: Session | undefined) => {
    if (!session || !inboxReadSource) return;
    const observed = mobileInboxRead(listSnapshot, session);
    if (observed && (offlineInboxAvailable || observed.choice.runs.length)) return observed;
  };
  const markSessionRead = (session: Session): void => {
    const observed = inboxRead(session);
    if (observed && inboxReadSource) {
      if (!taskActionCurrent() || client.inboxReadSourceKey() !== inboxReadSource) return;
      const feedback = taskActionFeedback("read", () => taskActionCurrent() && client.inboxReadSourceKey() === inboxReadSource);
      runMutation(() => client.markInboxRead(inboxReadSource, observed).then(feedback.afterSave), true);
      return;
    }
    const expected = mobileSessionAttention(state.owner, session);
    if (!expected || !attentionOwnerKey || !foreground || !mountedRef.current || AppState.currentState !== "active"
      || homeScopeRef.current !== homeScopeKey || client.sessionAttentionOwnerKey() !== attentionOwnerKey) return;
    setLocalError("");
    const feedback = taskActionFeedback("read", () => taskActionCurrent() && client.sessionAttentionOwnerKey() === attentionOwnerKey);
    void client.acknowledgeSessionAttention(attentionOwnerKey, session.sessionId, expected, { kind: "manual" }).then(feedback.afterSave).catch(error => {
      if (mountedRef.current && AppState.currentState === "active" && client.sessionAttentionOwnerKey() === attentionOwnerKey) {
        setLocalError(errorText(error, locale));
      }
    });
  };
  const canArchiveOffline = (session: Session | undefined): boolean => offlineInboxAvailable && session?.inboxSnoozeAllowed === true
    && !session.archived && !session.pinned && !session.worktree && !session.inboxCompletion?.keepOpen && session.state !== SessionState.RUNNING && session.state !== SessionState.RECOVERING
    && !mobileTaskFollowsActiveAutomation(state.owner, session);
  const inboxDisposition = (session: Session, action: () => Promise<boolean>) => inboxClear ? inboxClear.act(session.sessionId, action) : action();
  const toggleArchive = (session: Session): void => {
    if (isWorkerHistory(session)) return;
    const feedback = taskActionFeedback("commit", taskActionCurrent);
    if (canArchiveOffline(session)) {
      runMutation(() => client.queueOfflineInbox(session.sessionId, session.nativeBinding?.runtimeGeneration, "complete", inboxCompletionView(session)).then(feedback.afterSave), true);
      return;
    }
    runMutation(() => session.archived
      ? client.setSessionArchived(session.sessionId, false, "", feedback.confirm)
      : inboxDisposition(session, () => archiveMobileSession(client, session.sessionId, locale, taskActionCurrent, feedback.confirm, feedback.approved)));
  };
  const completeInboxTask = (item: MobileHomeSessionItem, keepActive: boolean): void => {
    if (item.workerRunning || mobileHomeSourceKey(client.state) !== homeScopeKey || client.state.owner?.generation !== state.owner?.generation) return;
    const session = item.session, generation = session.nativeBinding?.runtimeGeneration;
    if (!offlineInboxAvailable && !keepActive) return toggleArchive(session);
    const feedback = taskActionFeedback("commit", taskActionCurrent);
    const expected = inboxCompletionView(session);
    if (offlineInboxAvailable) runMutation(() => client.queueOfflineInbox(session.sessionId, generation,
      expected?.showCompleted ? "reopen" : "complete", ...(expected ? [expected] as const : [])).then(feedback.afterSave), true);
    else runMutation(() => inboxDisposition(session, () => client.completeRetainedInboxTask(session.sessionId, generation,
      inboxCompletionTime(session, item.unreadRunAt), ...(expected ? [expected] as const : [])).then(feedback.afterSave)));
  };
  const changeSnooze = (session: Session, choice: TaskSnoozeChoice): void => {
    setSnoozeTask(undefined);
    const current = client.state.owner?.sessions.find(row => row.sessionId === session.sessionId);
    if (session.partnerSnoozeAllowed && (offlineInboxAvailable || !current?.partnerSnoozeAllowed || current.targetId !== session.targetId
      || current.nativeBinding?.runtimeGeneration !== session.nativeBinding?.runtimeGeneration)) return;
    if (mobileHomeSourceKey(client.state) === homeScopeKey) runMutation(() => offlineInboxAvailable
      ? client.queueOfflineInbox(session.sessionId, session.nativeBinding?.runtimeGeneration, choice) : choice === "wake" ? client.setSessionSnooze(session.sessionId, choice)
        : inboxDisposition(session, () => client.setSessionSnooze(session.sessionId, choice)), true);
  };
  const openOptions = (session: Session): void => {
    if (!foreground || !mountedRef.current || AppState.currentState !== "active") return;
    if (state.status !== "connected" && state.status !== "offline") return;
    optionsGenerationRef.current += 1;
    optionsSessionRef.current = session;
    setOptionsSession(session);
  };
  const closeOptions = (): void => {
    optionsGenerationRef.current += 1;
    optionsSessionRef.current = undefined;
    setOptionsSession(undefined);
  };
  const applyOption = (session: Session, action: SessionOption): void => {
    if (action === "copy-link") {
      void copySessionLink(session);
    } else if (state.status !== "connected" && !(offlineInboxAvailable && (action === "snooze" || action === "archive" || action === "mark-read"))) {
      return;
    } else if (action === "rename") {
      setRenameDraft(session.displayName);
      setRenameSession(session);
    } else if (action === "mark-read") {
      markSessionRead(session);
    } else if (action === "mark-unread") {
      if (!attentionOwnerKey || client.sessionAttentionOwnerKey() !== attentionOwnerKey || !taskActionCurrent()) return;
      const feedback = taskActionFeedback("commit", taskActionCurrent);
      runMutation(() => client.markSessionUnread(attentionOwnerKey, session).then(feedback.afterSave));
    } else if (action === "snooze") {
      const current = (offlineInboxAvailable ? client.offlineInboxProjection() : state.owner)?.sessions.find(task => task.sessionId === session.sessionId);
      if (!current || current.archived || !(current.inboxSnoozeAllowed || current.partnerSnoozeAllowed && !offlineInboxAvailable)
        || current.targetId !== session.targetId || current.nativeBinding?.runtimeGeneration !== session.nativeBinding?.runtimeGeneration) return;
      if (taskSnoozeDeadline(mobileTaskSnooze(current)) > Date.now()) changeSnooze(current, "wake");
      else setSnoozeTask(current);
    } else if (action === "tags") {
      setTaskTagSessionId(session.sessionId);
    } else if (action.startsWith("tag:")) {
      const taskTagId = action.slice(4);
      const attached = session.taskTags.some((tag) => tag.taskTagId === taskTagId);
      runMutation(() => client.setSessionTaskTag(session.sessionId, taskTagId, !attached));
    } else if (action === "pin") togglePin(session);
    else if (action === "archive") toggleArchive(session);
    else Alert.alert(
      mobileMessage(locale, "home.deleteTitle", { name: session.displayName || mobileMessage(locale, "home.untitledTask") }),
      mobileMessage(locale, "home.deleteBody"),
      [{ text: mobileMessage(locale, "common.cancel"), style: "cancel" },
        { text: mobileMessage(locale, "common.deleteTask"), style: "destructive", onPress: () => runMutation(() => client.deleteSession(session.sessionId)) }]
    );
  };
  const scheduleOption = (action: SessionOption): void => {
    if (state.status !== "connected" && (state.status !== "offline" || action !== "copy-link"
      && !(offlineInboxAvailable && (action === "snooze" || action === "archive" || action === "mark-read")))) {
      closeOptions();
      return;
    }
    const session = optionsSessionRef.current;
    if (!session) return;
    const generation = ++optionsGenerationRef.current;
    const sourceKey = homeScopeKey;
    optionsSessionRef.current = undefined;
    setOptionsSession(undefined);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (mountedRef.current && AppState.currentState === "active" && homeScopeRef.current === sourceKey
        && optionsGenerationRef.current === generation && optionsSessionRef.current === undefined) applyOption(session, action);
    }));
  };
  useEffect(() => {
    if (state.status !== "connected") {
      swipeRegistry.closeOpenRow();
      setRenameSession(undefined);
      setSnoozeTask(undefined);
      setTaskTagSessionId(undefined);
    }
    if (state.status === "connected" || state.status === "offline") return;
    optionsGenerationRef.current += 1;
    optionsSessionRef.current = undefined;
    setOptionsSession(undefined);
  }, [state.status, swipeRegistry]);
  useEffect(() => {
    optionsGenerationRef.current += 1;
    optionsSessionRef.current = undefined;
    setOptionsSession(undefined);
    setRenameSession(undefined);
    setSnoozeTask(undefined);
    setTaskTagSessionId(undefined);
    swipeRegistry.closeOpenRow();
  }, [foreground, homeScopeKey, host, swipeRegistry]);

  const toggleProjectFold = (key: string): void => {
    if (homeScopeRef.current !== homeScopeKey) return;
    swipeRegistry.closeOpenRow();
    setProjectFolds(previous => {
      const keys = new Set(previous?.source === homeScopeKey ? previous.keys : []);
      if (keys.has(key)) keys.delete(key);
      else keys.add(key);
      return { source: homeScopeKey, keys };
    });
  };
  const openProjectView = (section: MobileHomeSection): void => {
    const projectId = section.items[0]?.session.projectId;
    if (projectId === undefined || homeScopeKey !== mobileHomeSourceKey(client.state)) return;
    swipeRegistry.closeOpenRow();
    setRequestedProjectView({ source: homeScopeKey, projectId, statusFilter });
  };

  const searchRow = <View style={styles.searchRow}>
    <TextInput key={homeScopeKey} ref={searchRef} testID="home.search.input" accessibilityLabel={mobileMessage(locale, "home.search")}
      placeholder={mobileMessage(locale, "home.search")} autoCapitalize="none" autoCorrect={false} returnKeyType="search"
      placeholderTextColor={colors.muted} smartInsertDelete={false} spellCheck={false}
      value={nativeSearch ? undefined : search} defaultValue={nativeSearch?.initial}
      onFocus={searchAtBottom ? () => setFocusedSearch({ scope: homeScopeKey, initial: search }) : undefined}
      onBlur={searchAtBottom ? () => setFocusedSearch(current => current?.scope === homeScopeKey ? undefined : current) : undefined}
      onChangeText={value => { if (homeScopeRef.current === homeScopeKey) setSearch(value); }}
      style={[styles.input, styles.searchInput, { color: colors.ink, backgroundColor: colors.surface, borderColor: colors.border }]} />
    {search !== "" && <Pressable accessibilityRole="button"
      accessibilityLabel={mobileMessage(locale, "conversationSearch.clear")}
      onPress={() => {
        if (homeScopeRef.current !== homeScopeKey) return;
        if (nativeSearch) searchRef.current?.clear();
        setSearch("");
      }}
      style={[styles.headerIconButton, { borderColor: colors.border, backgroundColor: colors.surface }]}>
      <Text style={[styles.headerIcon, { color: colors.muted }]}>×</Text>
    </Pressable>}
    {searchPending && <ActivityIndicator accessibilityLabel={mobileMessage(locale, "home.search")} color={colors.accent} />}
    {normalizedSearch ? <Action colors={colors} compact
      label={mobileMessage(locale, "home.searchFilters") + (searchFilterCount ? ` (${searchFilterCount})` : "")}
      onPress={() => {
        if (activeSearchScope.current !== homeScopeKey || mobileHomeSourceKey(client.state) !== homeScopeKey) return;
        setSearchOptions(current => current === searchOptions ? { source: homeScopeKey, display: searchDisplay, open: true } : current);
      }} />
      : <Action label={mobileMessage(locale, "home.display")} colors={colors} compact
        onPress={() => { if (activeDisplay.current === displayScope) setDisplaySource(displayScope); }} />}
  </View>;
  return <MobileKeyboardAvoidingView style={styles.fill} keyboard={homeKeyboard} consumedBottomInset={homeBottomInset}
    enabled={searchAtBottom && foreground && projectView === undefined}>
    <View style={styles.homeHeader}>
      <Pressable ref={menuButtonRef} accessibilityRole="button" accessibilityLabel={mobileMessage(locale, "home.openMenu")} onPress={() => navigate({ kind: "menu" })}
        style={[styles.headerIconButton, { borderColor: colors.border, backgroundColor: colors.surface }]}>
        <Text style={[styles.headerIcon, { color: colors.ink }]}>☰</Text>
      </Pressable>
      <View style={[styles.homeTitle, colors.canvas && { backgroundColor: colors.surface, borderRadius: mobileRadius.control, paddingHorizontal: 12, paddingVertical: 4 }]}>
        <Text style={[styles.homeTitleText, { color: colors.ink }]} numberOfLines={1}>{state.node?.displayName || "Joko"}</Text>
        <Text style={[styles.caption, { color: colors.muted }]}>{mobileMessage(locale, "common.tasks")}</Text>
      </View>
      {!newTaskInSystemBar && <Action label={mobileMessage(locale, "common.new")} onPress={() => navigate({ kind: "new-task" })} colors={colors} compact disabled={!canOpenMobileNewTask(state)} />}
    </View>
    <MobileSharedTaskEntries client={client} colors={colors} locale={locale} foreground={foreground} onOpen={onSelect} />
    {foreground && state.status === "connected" && <MobileInputHandoffHomeEntry colors={colors} state={state} locale={locale} onOpen={sessionId => navigate({ kind: "session", sessionId })} />}
    {(incomingShare.batch || incomingShare.error) && <View style={[styles.card,
      { marginHorizontal: 16, marginBottom: 8, backgroundColor: colors.surface, borderColor: colors.border }]}>
      <Text accessibilityRole="alert" style={[styles.caption, { color: incomingShare.error ? colors.negative : colors.ink }]}>
        {incomingShare.error ? mobileMessage(locale, "incoming.inboxError") : mobileMessage(locale, "incoming.waiting", {
          count: incomingShare.batch?.status === "ready"
            ? incomingShare.batch.items.length + incomingShare.batch.overflowCount : 1,
          items: mobileMessage(locale, "incoming.items")
        })}
      </Text>
      <View style={styles.actionRow}>
        {incomingShare.batch && <Action colors={colors} compact label={mobileMessage(locale, "incoming.open")}
          onPress={() => navigate({ kind: "incoming-share" })} disabled={!state.activeProfileId} />}
        {incomingShare.error && <Action colors={colors} compact label={mobileMessage(locale, "incoming.retry")}
          disabled={incomingShare.busy} onPress={() => void mobileIncomingShare.refresh().catch(() => undefined)} />}
      </View>
    </View>}
    {(state.status === "connecting" || state.status === "offline") && <View
      accessibilityRole="alert"
      style={[styles.connectionNotice, { backgroundColor: colors.surface, borderColor: colors.border }]}
    >
      <View style={[styles.statusDot, { backgroundColor: state.status === "connecting" ? colors.accent : colors.negative }]} />
      <View style={styles.fill}>
        <Text style={[styles.label, { color: colors.ink }]}>{mobileMessage(locale,
          state.status === "connecting" ? "home.reconnecting" : "home.offline")}</Text>
        {state.offlineSnapshotAt !== undefined && <Text style={[styles.caption, { color: colors.muted }]}>
          {mobileMessage(locale, offlineInboxAvailable ? "taskInbox.offlineSummary" : "home.offlineSummary", {
            age: mobileOfflineAgeLabel(state.offlineSnapshotAt, Date.now(), locale)
          })}
        </Text>}
        {state.error && <Text style={[styles.caption, { color: colors.muted }]} numberOfLines={2}>{state.error}</Text>}
      </View>
      {state.status === "offline" && <Action label={mobileMessage(locale, "common.retry")}
        onPress={() => void client.refresh()} colors={colors} compact />}
    </View>}
    {state.status === "connected" && state.error && <Banner text={localizeWorktreeRestoreMessage(state.error, locale)} colors={colors} />}
    {client.offlineInboxRejected?.() && <Banner text={mobileMessage(locale, "taskInbox.rejected")} colors={colors} />}
    {projectWorkspace !== undefined ? <View style={[styles.searchRow, colors.canvas && { backgroundColor: colors.surface, borderRadius: mobileRadius.control, paddingHorizontal: 10, paddingVertical: 4 }]}>
      <Back colors={colors} label={mobileMessage(locale, "common.tasks")}
        accessibilityLabel={mobileMessage(locale, "common.backTo", { label: mobileMessage(locale, "common.tasks") })} onPress={closeProjectView} />
      {projectProfile && <MobileProjectSettingsButton colors={colors} locale={locale} api={projectProfile} onOpen={openProjectSettings} />}
      <Text accessibilityRole="header" style={[styles.title, styles.fill, { color: colors.ink }]} numberOfLines={1}>{
        state.owner?.targets.find(target => target.targetId === projectWorkspace.targetId)?.displayName || projectWorkspace.displayName
        || mobileMessage(locale, "home.section.project")
      }</Text>
    </View> : !searchAtBottom && searchRow}
    {normalizedSearch !== "" && currentSearch && !searchPending && state.homeSearchPoolCapped === true && <View
      accessibilityLiveRegion="polite"
      style={[styles.searchPartial, { backgroundColor: colors.surface, borderColor: colors.border }]}>
      <Text style={[styles.caption, { color: colors.muted }]}>{mobileMessage(locale, "home.searchPartial")}</Text>
    </View>}
    <View accessibilityRole="tablist" style={styles.filterRow}>
      {projectView === undefined && !normalizedSearch && <Pressable accessibilityRole="tab"
        accessibilityState={{ selected: taskInboxShown }} onPress={() => setViewState({ ...currentView, taskInbox: true })}
        style={[styles.filterChip, { borderColor: taskInboxShown ? colors.accent : colors.border,
          backgroundColor: taskInboxShown ? colors.brandBackground : colors.surface }]}>
        <Text style={[styles.caption, { color: colors.ink }]}>{mobileMessage(locale, "taskInbox.title")}</Text>
      </Pressable>}
      {(["active", "archived", "all"] as const).map((filter) => <Pressable key={filter} accessibilityRole="tab"
        accessibilityState={{ selected: !taskInboxShown && filter === listStatusFilter }} onPress={() => setStatusFilter(filter)}
        style={[styles.filterChip, { borderColor: !taskInboxShown && filter === listStatusFilter ? colors.accent : colors.border,
          backgroundColor: !taskInboxShown && filter === listStatusFilter ? colors.brandBackground : colors.surface }]}>
        <Text style={[styles.caption, { color: colors.ink }]}>{mobileMessage(locale, `home.filter.${filter}`)}</Text>
      </Pressable>)}
    </View>
    {normalizedSearch && <View accessibilityRole="tablist" accessibilityLabel={mobileMessage(locale, "home.searchSort")} style={[styles.filterRow, { flexWrap: "wrap" }]}>
      {(["relevance", "activityDesc", "activityAsc"] as const).map((sort) => <Pressable key={sort} accessibilityRole="tab"
        accessibilityState={{ selected: sort === searchSort }} onPress={() => setSearchSort(sort)}
        style={[styles.filterChip, { borderColor: sort === searchSort ? colors.accent : colors.border,
          backgroundColor: sort === searchSort ? colors.brandBackground : colors.surface }]}>
        <Text style={[styles.caption, { color: colors.ink }]}>{mobileMessage(locale, `home.searchSort.${sort}`)}</Text>
      </Pressable>)}
    </View>}
    {currentSearch && state.homeSearchError && normalizedSearch && <Banner text={state.homeSearchError} colors={colors} />}
    {localError && <Banner text={localError} colors={colors} />}
    {copyNotice && <Notice text={copyNotice} colors={colors} locale={locale}
      dismissAccessibilityLabel={mobileMessage(locale, "actions.dismissCopyNotice")}
      onDismiss={() => setCopyNotice("")} />}
    <PendingReceipts items={state.pending.filter((item) => ["rename", "pin", "archive", "delete", "snooze", "task-tag"].includes(item.kind))}
      colors={colors} locale={locale} disabled={state.status !== "connected"} onError={setLocalError} />
    {inboxClear && pendingInboxIds.length === 0 && <InboxCleared
      label={mobileMessage(locale, clearedInbox === inboxClear ? "taskInbox.cleared" : "taskInbox.caughtUp")} celebrate={clearedInbox === inboxClear} colors={colors} />}
    <SectionList ref={listRef} key={scrollKey} sections={listSections} keyExtractor={(item) => item.session.sessionId}
      keyboardShouldPersistTaps="handled"
      scrollEnabled={reorderProjects.marker === undefined} stickySectionHeadersEnabled={reorderEnabled ? false : undefined}
      onLayout={event => { listScroll.viewportHeight = event.nativeEvent.layout.height; restoreListScroll(); }}
      onContentSizeChange={(_width, height) => { listScroll.contentHeight = height; restoreListScroll(); }}
      onScroll={event => {
        const offset = event.nativeEvent.contentOffset.y;
        if (scrollOffsets && mountedRef.current && latestListScroll.current.list === listScroll && latestListScroll.current.enabled
          && listScroll.pendingOffset === 0 && Number.isFinite(offset) && offset >= 0) scrollOffsets.set(scrollKey, offset);
      }}
      scrollEventThrottle={16}
      ListHeaderComponent={<>{projectView === undefined && onPartners ? <MobileHomePartners roster={partnerRoster} groups={partnerGroupRoster} storage={mobilePlainStorage}
        active={foreground} visible={statusFilter !== "archived"} query={search} colors={colors} locale={locale}
        display={normalizedSearch ? searchDisplay : display}
        snapshot={state.status === "connected" && !taskInboxShown ? state.owner : undefined} onVisibleTasks={onVisiblePartnerTasks}
        onOpenTask={state.status === "connected" && !taskInboxShown ? sessionId => navigate({ kind: "session", sessionId }) : undefined}
        canCreate={!!client.partnerCreationTransport()} onOpen={entry => navigate({ kind: "page", action: () => onPartners(entry) })} /> : undefined}{taskPages.header}</>}
      renderSectionHeader={({ section }) => {
        if (section.kind === "search" || (section.kind === "project" && projectView !== undefined)) return null;
        if (section.kind !== "project") return <Text style={[styles.listSectionTitle, { color: colors.muted }, colors.canvas && { backgroundColor: colors.surface, borderRadius: mobileRadius.control, paddingHorizontal: 10, alignSelf: "flex-start" }]}>{section.title}</Text>;
        return <MobileHomeProjectHeading section={section} expanded={foldedProjectKeys?.has(section.key) !== true} locale={locale} colors={colors}
          onEditProject={openProjectSettings}
          reorderable={reorderEnabled} reorder={reorderProjects} onToggle={() => toggleProjectFold(section.key)}
          onStartDrag={() => swipeRegistry.closeOpenRow()} />;
      }}
      renderSectionFooter={({ section }) => projectView === undefined && section.kind === "project" && section.data.length > 0
        && section.data.length < section.items.length ? <Pressable accessibilityRole="button" onPress={() => openProjectView(section)} style={[styles.homeProjectFooter, colors.canvas && { backgroundColor: colors.surface, borderRadius: mobileRadius.control, paddingHorizontal: 10, alignSelf: "flex-start" }]}>
          <Text style={[styles.label, { color: colors.accent }]}>{mobileMessage(locale, "home.projectViewAll", { count: section.items.length })}</Text>
        </Pressable> : null}
      ListEmptyComponent={taskPages.header || searchPending || nestedPartnerTasks?.length || inboxClear && pendingInboxIds.length === 0 ? undefined : <Centered label={mobileMessage(locale, state.offlineSnapshotAt !== undefined
        ? "home.empty.offline" : state.status !== "connected" ? "home.empty.reconnect" : normalizedSearch
          ? "home.empty.search" : projectView === undefined && hasMobileHomeDisplayFilters(display) ? "home.empty.filters"
          : listStatusFilter === "archived" ? "home.empty.archived" : "home.empty.default")} colors={colors} />}
      renderItem={({ item, section }) => {
        const attention = mobileSessionAttention(listSnapshot, item.session);
        const runNotice = item.unreadRunNotice && mobileMessage(locale,
          item.unreadRunNotice === "error" ? "automation.run.unreadFailed" : "automation.run.unreadCompleted");
        const unread = attention !== undefined || runNotice !== undefined;
        const canMarkRead = attention !== undefined && attentionOwnerKey !== undefined || !!inboxRead(item.session);
        const workerSource = mobileWorkerSourceLabel(item.session, locale);
        const snooze = taskSnoozeDeadline(mobileTaskSnooze(item.session));
        const hasPairedDraft = item.session.sessionId !== currentSessionId && !item.session.archived
          && pairedDraftSessionIds?.has(item.session.sessionId) === true;
        const keepActive = item.session.inboxCompletion?.keepOpen === true || item.session.pinned || section.kind === "taskInbox" && mobileTaskFollowsActiveAutomation(state.owner, item.session);
        const inbox = section.kind === "taskInbox";
        const pending = pendingInbox.some(row => typeof row.choice !== "object" && row.sessionId === item.session.sessionId
          && row.generation === item.session.nativeBinding?.runtimeGeneration.toString());
        const primary = inbox && section.key !== "working" && !item.workerRunning && !item.session.archived
          && (item.session.inboxSnoozeAllowed || item.session.inboxCompletion?.keepOpen) ? {
            label: item.session.inboxCompletion?.showCompleted ? "taskInbox.reopen" as const : "taskInbox.done" as const,
            disabled: !!item.session.worktree && !item.session.inboxCompletion || state.status !== "connected" && !offlineInboxAvailable
              || !item.session.inboxCompletion && keepActive && !item.session.attention?.unread && item.unreadRunAt === undefined
              || pending || item.session.state === SessionState.RUNNING || item.session.state === SessionState.RECOVERING,
            press: () => completeInboxTask(item, keepActive)
          } : undefined;
        const snoozeAction = inbox && !pending && !item.session.archived && !item.session.inboxCompletion?.showCompleted
          && (item.session.inboxSnoozeAllowed || item.session.partnerSnoozeAllowed && !offlineInboxAvailable) ? {
            label: snooze > filterNow ? "taskInbox.wake" as const : "taskInbox.snooze" as const,
            press: () => { if (taskActionCurrent()) applyOption(item.session, "snooze"); }
          } : undefined;
        return <SwipeableSessionRow session={item.session} registry={swipeRegistry} colors={colors} locale={locale}
          inbox={inbox || offlineInboxAvailable ? { scope: homeScopeKey, offline: offlineInboxAvailable, primary, snooze: snoozeAction } : undefined}
          onTogglePin={togglePin} onArchive={toggleArchive} onShowOptions={openOptions}
          onMarkRead={canMarkRead ? markSessionRead : undefined}
          disabled={state.status !== "connected" && !(offlineInboxAvailable && (primary || snoozeAction || canMarkRead))}>
          <View style={[styles.row, { backgroundColor: colors.surface,
            borderColor: item.session.sessionId === currentSessionId ? colors.accent : colors.border }]}>
            <Pressable disabled={state.busy && client.canOpenCachedTaskWhileConnecting?.(item.session.sessionId) !== true}
              accessibilityRole="button" accessibilityLabel={mobileMessage(locale, "home.openTask", {
              name: item.session.displayName || mobileMessage(locale, "home.untitled")
            })}
              accessibilityHint={[unread && mobileMessage(locale, "home.taskUnread"), runNotice, hasPairedDraft && mobileMessage(locale, "home.draftBadge"), workerSource].filter(Boolean).join(" · ") || undefined}
              accessibilityState={{ selected: item.session.sessionId === currentSessionId }}
              onPress={() => {
                if (swipeRegistry.closeOpenRow()) return;
                const sessionId = item.session.sessionId;
                const matchesName = matchesMobileHomeSearchName(item, normalizedSearch);
                const match = matchesName ? undefined : currentMessageMatches.get(sessionId);
                navigate({ kind: "session", sessionId, ...(match?.eventId ? { searchMatch: match } : {}) });
              }} style={styles.sessionRowBody}>
              <View style={styles.fill}><View style={styles.statusTitle}>
                {unread && <View testID="session-unread-dot" accessible={false} style={[styles.taskUnreadDot, { backgroundColor: colors.accent }]} />}
                <Text style={[styles.label, styles.homeTaskTitle, { color: colors.ink }]} numberOfLines={1}>{item.session.displayName
                  || mobileMessage(locale, "home.untitledTask")}</Text>
                {hasPairedDraft && <Text testID={`session-draft-badge-${item.session.sessionId}`} style={[styles.badge, { color: colors.accent, backgroundColor: colors.brandBackground }]}>{mobileMessage(locale, "home.draftBadge")}</Text>}
                <MobileTaskTagDots tags={item.session.taskTags} locale={locale} dark={colors.dark} />
                {workerSource && <Text style={[styles.badge, { color: colors.muted }]} numberOfLines={1}>{workerSource}</Text>}
                {item.session.pinned && <Text style={[styles.badge, { color: colors.ink, backgroundColor: colors.brandBackground }]}>{mobileMessage(locale, "common.pinned")}</Text>}
              </View>
                <Text style={[styles.caption, { color: colors.muted }]} numberOfLines={1}>{runNotice && runNotice + " · "}{item.navigationName} · {
                  !item.session.archived && snooze > filterNow
                    ? Number.isFinite(snooze) ? new Date(snooze).toLocaleString(locale) : mobileMessage(locale, "taskInbox.indefinitely")
                    : sessionState(item.workerRunning && item.session.state === SessionState.IDLE ? SessionState.RUNNING : item.session.state, locale)}</Text></View>
            </Pressable>
            {pendingInbox.filter(row => row.sessionId === item.session.sessionId && row.generation === item.session.nativeBinding?.runtimeGeneration.toString()).map(row =>
              <View key={row.operationId}><Text style={[styles.caption, { color: colors.muted }]}>{typeof row.choice === "object" && mobileMessage(locale, "home.markTaskRead") + " · "}{mobileMessage(locale, "taskInbox.pending")}</Text>
                {!row.sent && <Action colors={colors} compact label={typeof row.choice === "object"
                  ? mobileMessage(locale, "common.cancel") + " · " + mobileMessage(locale, "home.markTaskRead") : mobileMessage(locale, "common.cancel")}
                  onPress={() => runMutation(() => client.cancelOfflineInbox(row.operationId), true)} />}</View>)}
            {primary && <Action colors={colors} compact label={mobileMessage(locale, primary.label)}
              disabled={primary.disabled} onPress={primary.press} />}
            <Pressable accessibilityRole="button" accessibilityLabel={mobileMessage(locale, "home.optionsFor", {
              name: item.session.displayName || mobileMessage(locale, "home.untitledTask")
            })}
              accessibilityState={{ disabled: state.status !== "connected" && state.status !== "offline" }}
              disabled={state.status !== "connected" && state.status !== "offline"}
              onPress={() => { swipeRegistry.closeOpenRow(); openOptions(item.session); }} style={styles.rowOptions}>
              <Text style={[styles.rowOptionsText, { color: colors.muted }]}>•••</Text>
            </Pressable>
          </View>
        </SwipeableSessionRow>;
      }}
      refreshing={state.status === "connecting"} onRefresh={() => void client.refresh()}
      onScrollBeginDrag={() => { listScroll.pendingOffset = 0; swipeRegistry.closeOpenRow(); }}
      contentContainerStyle={styles.list} />
    {taskPages.modal}
    {projectCreation.sheet}
    {currentSettings && <MobileProjectSettingsSheet key={currentSettings.key} colors={colors} locale={locale}
      api={client.projectApi(currentSettings.id)} onClose={() => setProjectSettings(undefined)}
      onRefresh={async pending => {
        if (client.projectPresentationKey(currentSettings.id) !== currentSettings.key) return;
        if (pending) await client.reconcile(); else await client.refresh();
      }} />}
    {searchAtBottom && projectView === undefined && searchRow}
    {foreground && searchOptions?.open && searchOptions.source === searchScope && <MobileHomeDisplaySheet pagePlugins={taskPages.plugins}
      search state={state} display={searchDisplay} colors={colors} locale={locale}
      onClose={() => setSearchOptions(current => current === searchOptions ? { ...searchOptions, open: false } : current)}
      onChange={next => {
        if (activeSearchScope.current !== homeScopeKey || homeScopeKey !== mobileHomeSourceKey(client.state)) return;
        setSearchOptions(current => current === searchOptions ? { ...searchOptions, display: next } : current);
      }} />}
    {displaySource === displayScope && foreground && !normalizedSearch && projectView === undefined && <MobileHomeDisplaySheet pagePlugins={taskPages.plugins}
      state={state} display={display} colors={colors} locale={locale}
      onEditProject={openProjectSettings}
      onCreateProject={projectCreation.open ? () => { setDisplaySource(undefined); projectCreation.open?.(); } : undefined}
      onClose={() => setDisplaySource(undefined)}
      onChange={next => {
        if (next.projectOrder === "manual" && display.projectOrder !== "manual" && next.manualProjectOrder.length === 0) {
          applyHomeDisplay({ ...next, manualProjectOrder: projectOrder(visibleProjectKeys) });
        } else applyHomeDisplay(next);
      }} />}
    <Modal visible={(state.status === "connected" || state.status === "offline") && optionsSession !== undefined} transparent animationType="none"
      onRequestClose={closeOptions} statusBarTranslucent>
      <View style={styles.sheetRoot}>
        <Pressable accessibilityRole="button" accessibilityLabel={mobileMessage(locale, "home.closeOptions")}
          onPress={closeOptions} style={styles.modalBackdrop} />
        <SafeAreaView accessibilityViewIsModal style={[styles.optionSheet, { backgroundColor: colors.surface, borderColor: colors.border }]} edges={["bottom", "left", "right"]}>
          <Text style={[styles.label, { color: colors.ink }]} numberOfLines={1}>{optionsSession?.displayName
            || mobileMessage(locale, "home.taskOptions")}</Text>
          <MenuRow label={mobileMessage(locale, "common.rename")} onPress={() => scheduleOption("rename")} colors={colors}
            disabled={state.status !== "connected"} />
          {(mobileSessionAttention(state.owner, optionsSession) !== undefined || inboxRead(optionsSession)) && <MenuRow
            label={mobileMessage(locale, "home.markTaskRead")} onPress={() => scheduleOption("mark-read")} colors={colors}
            disabled={!attentionOwnerKey && !inboxRead(optionsSession)} />}
          {optionsSession?.manualUnreadSupported && attentionOwnerKey && !optionsSession.archived && !optionsSession.attention?.unread
            && (optionsSession.state === SessionState.IDLE || optionsSession.state === SessionState.ERROR)
            && (optionsSession.attention || optionsSession.lastUserInputAt) && <MenuRow colors={colors}
              label={mobileMessage(locale, "home.markTaskUnread")} onPress={() => scheduleOption("mark-unread")} />}
          {optionsSession && (optionsSession.inboxSnoozeAllowed || optionsSession.partnerSnoozeAllowed && state.status === "connected")
            && !optionsSession.archived && <MenuRow colors={colors} disabled={state.status !== "connected" && !offlineInboxAvailable}
            label={mobileMessage(locale, taskSnoozeDeadline(mobileTaskSnooze(optionsSession)) > filterNow ? "taskInbox.wake" : "taskInbox.snooze")}
            onPress={() => scheduleOption("snooze")} />}
          <MobileTaskTagQuickChoices tags={state.owner?.taskTagCatalog?.taskTags ?? []} selected={optionsSession?.taskTags ?? []}
            locale={locale} colors={colors} disabled={state.status !== "connected"} onSelect={id => scheduleOption(`tag:${id}`)} />
          <MenuRow label={mobileMessage(locale, "taskTags.manage")} onPress={() => scheduleOption("tags")} colors={colors}
            disabled={state.status !== "connected"} />
          <MenuRow label={mobileMessage(locale, copyBusy ? "actions.copyingLink" : "actions.copyTaskLink")}
            onPress={() => scheduleOption("copy-link")} colors={colors}
            disabled={copyBusy} />
          <MenuRow label={mobileMessage(locale, optionsSession?.pinned ? "common.unpin" : "common.pin")}
            onPress={() => scheduleOption("pin")} colors={colors} disabled={state.status !== "connected"} />
          <MenuRow label={mobileMessage(locale, optionsSession?.archived ? "common.restore" : "common.archive")}
            onPress={() => scheduleOption("archive")} colors={colors}
            disabled={(state.status !== "connected" && !canArchiveOffline(optionsSession)) || (optionsSession !== undefined && isWorkerHistory(optionsSession))} />
          <MenuRow label={mobileMessage(locale, "common.deleteTask")} onPress={() => scheduleOption("delete")} colors={colors}
            disabled={state.status !== "connected"} />
          <Action label={mobileMessage(locale, "common.cancel")} onPress={closeOptions} colors={colors} />
        </SafeAreaView>
      </View>
    </Modal>
    {snoozeTask && (state.status === "connected" || offlineInboxAvailable && snoozeTask.inboxSnoozeAllowed) && <MobileTaskSnoozeSheet
      key={snoozeTask.sessionId} colors={colors} locale={locale} onClose={() => setSnoozeTask(undefined)}
      onChoose={choice => changeSnooze(snoozeTask, choice)} />}
    <Modal visible={state.status === "connected" && renameSession !== undefined} transparent animationType="fade"
      onRequestClose={() => setRenameSession(undefined)} statusBarTranslucent>
      <View style={styles.dialogRoot}>
        <View accessibilityViewIsModal style={[styles.renameDialog, { backgroundColor: colors.surface, borderColor: colors.border }]}>
          <Text style={[styles.title, { color: colors.ink }]}>{mobileMessage(locale, "home.renameTitle")}</Text>
          <Field label={mobileMessage(locale, "home.taskName")} value={renameDraft} onChange={setRenameDraft}
            placeholder={mobileMessage(locale, "home.taskName")} colors={colors} />
          <View style={styles.actionRow}>
            <Action label={mobileMessage(locale, "common.cancel")} onPress={() => setRenameSession(undefined)} colors={colors} />
            <Action label={mobileMessage(locale, "common.rename")} disabled={state.status !== "connected" || !renameDraft.trim() || state.busy} onPress={() => {
              const target = renameSession;
              if (!target) return;
              setRenameSession(undefined);
              runMutation(() => client.renameSession(target.sessionId, renameDraft));
            }} colors={colors} />
          </View>
        </View>
      </View>
    </Modal>
    <MobileTaskTagsSheet
      fromHome
      visible={state.status === "connected" && taskTagSessionId !== undefined}
      session={state.owner?.sessions.find((session) => session.sessionId === taskTagSessionId)}
      catalog={state.owner?.taskTagCatalog}
      client={client}
      colors={colors}
      locale={locale}
      onClose={() => setTaskTagSessionId(undefined)}
    />
  </MobileKeyboardAvoidingView>;
}

type SessionOption = "rename" | "mark-read" | "mark-unread" | "copy-link" | "pin" | "archive" | "delete" | "snooze" | "tags" | `tag:${string}`;

function MobileTaskSnoozeSheet({ colors, locale, onClose, onChoose }: Pick<ScreenProps, "colors" | "locale"> & {
  readonly onClose: () => void;
  readonly onChoose: (choice: TaskSnoozeChoice) => void;
}) {
  const [custom, setCustom] = useState("");
  const now = Date.now();
  const date = parseLocalTaskSnoozeTime(custom.trim().replace(" ", "T"), now);
  return <Modal visible transparent animationType="fade" onRequestClose={onClose} statusBarTranslucent>
    <View style={styles.dialogRoot}>
      <View accessibilityViewIsModal style={[styles.renameDialog, { backgroundColor: colors.surface, borderColor: colors.border, maxHeight: "90%" }]}>
        <ScrollView keyboardShouldPersistTaps="handled">
          <Text accessibilityRole="header" style={[styles.title, { color: colors.ink }]}>{mobileMessage(locale, "taskInbox.snooze")}</Text>
          {taskSnoozeChoices(now).map(({ id, until }) => <MenuRow key={id} label={mobileMessage(locale, `taskInbox.choice.${id}`)}
            colors={colors} onPress={() => onChoose(until)} />)}
          <MenuRow label={mobileMessage(locale, "taskInbox.indefinitely")} colors={colors} onPress={() => onChoose("indefinitely")} />
          <Field label={mobileMessage(locale, "taskInbox.custom")} placeholder="YYYY-MM-DD HH:mm" value={custom} onChange={setCustom} colors={colors} />
          <View style={styles.actionRow}>
            <Action label={mobileMessage(locale, "common.cancel")} colors={colors} onPress={onClose} />
            <Action label={mobileMessage(locale, "common.save")} colors={colors} disabled={date === undefined}
              onPress={() => { if (date !== undefined) onChoose(date); }} />
          </View>
        </ScrollView>
      </View>
    </View>
  </Modal>;
}

function NewTaskProjectIcon({ targetId, colors }: { readonly targetId: string; readonly colors: Colors }) {
  const project = client.projectApi?.(targetId);
  return project ? <MobileProjectArtwork api={project} colors={colors} /> : null;
}

function MobileHomeProjectHeading({ section, expanded, colors, locale, reorderable, reorder, onToggle, onStartDrag, onEditProject }: {
  readonly section: MobileHomeSection;
  readonly onEditProject: (id: string) => void;
  readonly expanded: boolean;
  readonly colors: Colors;
  readonly locale: MobileSupportedLocale;
  readonly reorderable: boolean;
  readonly reorder: ReturnType<typeof useMobileHomeProjectReorder>;
  readonly onToggle: () => void;
  readonly onStartDrag: () => void;
}) {
  const { register, marker } = reorder;
  const { key, title } = section;
  const project = client.projectApi?.(key.slice("project:".length));
  const registerHeading = useCallback((view: View | null) => register(key, view), [key, register]);
  const drop = marker?.drop?.key === key ? marker.drop : undefined;
  const collapsedRunning = !expanded && section.items.some(item => item.workerRunning === true
    || item.session.state === SessionState.RUNNING || item.session.state === SessionState.RECOVERING);
  return <View ref={reorderable ? registerHeading : undefined} collapsable={false} testID={`home-project-heading:${key}`}
    style={[styles.homeProjectHeading, colors.canvas && { backgroundColor: colors.surface, borderRadius: mobileRadius.control, paddingHorizontal: 8 }, { borderTopColor: drop?.after === false ? colors.accent : "transparent",
      borderBottomColor: drop?.after === true ? colors.accent : "transparent", opacity: marker?.sourceKey === key ? 0.65 : 1 }]}>
    {project && <MobileProjectSettingsButton api={project} colors={colors} locale={locale} onOpen={onEditProject} disabled={marker !== undefined} />}
    <Pressable accessibilityRole="button" accessibilityLabel={title} accessibilityState={{ expanded }} disabled={marker !== undefined}
      onPress={onToggle} style={[styles.homeProjectHeader, styles.fill]}>
      <Text style={[styles.listSectionTitle, styles.fill, { color: colors.muted }]} numberOfLines={1}>{title}</Text>
      {collapsedRunning && <View accessible={false} testID={`home-project-running:${key}`} style={[styles.statusDot, { backgroundColor: colors.accent, marginRight: 8 }]} />}
      <View accessible={false} style={[styles.homeProjectChevron, { borderColor: colors.muted,
        transform: [{ rotate: expanded ? "45deg" : "-45deg" }] }]} />
    </Pressable>
    {reorderable && <MobileReorderHandle label={mobileMessage(locale, "home.display.reorderProject", { name: title })}
      hint={mobileMessage(locale, "home.display.reorderProjectHint")} color={colors.muted} style={styles.homeProjectDragHandle}
      holdMs={600} disabled={marker !== undefined && marker.sourceKey !== key}
      onStart={y => { onStartDrag(); reorder.start(key, y); }} onMove={y => reorder.move(key, y)}
      onFinish={commit => reorder.finish(key, commit)} onStep={delta => reorder.step(key, delta)} />}
  </View>;
}

function MobileHomeDisplaySheet({ state, colors, locale, display, search, onChange, onClose, pagePlugins, onEditProject, onCreateProject }: ScreenProps & {
  readonly onCreateProject?: () => void;
  readonly onEditProject?: (id: string) => void;
  readonly pagePlugins: readonly (readonly [string, string])[];
  readonly display: MobileHomeDisplayPreferences;
  readonly search?: boolean;
  readonly onChange: (display: MobileHomeDisplayPreferences) => void;
  readonly onClose: () => void;
}) {
  const { height } = useWindowDimensions();
  const profileScope = mobileHomeSourceKey(state);
  const partnerShards = useSyncExternalStore(partnerRoster.subscribe, () => partnerRoster.snapshot);
  const savedSources = new Set(state.saved.map(mobilePartnerRosterSourceKey));
  const creators = partnerShards.flatMap(shard => {
    const { source } = shard;
    if (!savedSources.has(source.key)) return [];
    return (shard.catalog?.partners ?? shard.display).flatMap(partner => partner.lifecycle === "archived" ? []
      : [{ identity: { profileScope: source.key, partnerId: partner.partnerId },
        name: partner.displayName, device: source.profile.displayName }]);
  }).sort((a, b) => a.name.localeCompare(b.name) || a.device.localeCompare(b.device));
  const selectedBackends = taskBackendIds(display.backendId);
  const pluginNames = new Map(state.owner?.extensionCatalog?.entries.map(item => [item.extensionId, item.name] as const));
  const plugins = new Map<string, string>(pagePlugins);
  for (const session of state.owner?.sessions ?? []) {
    const original = session.taskSource;
    if (session.hidden || session.derivationOrigin?.sideChat || !original?.installationId || !original.extensionId) continue;
    plugins.set(original.installationId, pluginNames.get(original.extensionId) || original.extensionId);
  }
  const targets = new Map(state.owner?.targets.map(target => [target.targetId, target] as const));
  const projects = registeredProjectWorkspaces(state.owner).flatMap(workspace => {
    const target = targets.get(workspace.targetId);
    if (workspace.kind !== WorkspaceKind.USER_PROJECT || target?.state === TargetState.ARCHIVED || target?.state === TargetState.DELETING
      || search && target?.state !== TargetState.ACTIVE) return [];
    return [{ key: `project:${workspace.targetId}`, label: target?.displayName || workspace.displayName || mobileMessage(locale, "home.section.project"), path: workspace.serverPathDisplay }];
  }).sort((left, right) => left.label.localeCompare(right.label) || left.key.localeCompare(right.key));
  const projectChoices = [{ key: "dialogue", label: mobileMessage(locale, "home.section.dialogue"), path: "" }, ...projects];
  const updateProject = (key: string): void => {
    const selected = display.projectFilter === "all" ? [] : display.projectFilter;
    const next = selected.includes(key) ? selected.filter(item => item !== key) : [...selected, key];
    onChange({ ...display, projectFilter: next.length === 0 ? "all" : next });
  };
  const option = (key: string, label: string, checked: boolean, select: () => void, role: "radio" | "checkbox" = "radio", detail?: string) => (
    <Pressable key={key} accessibilityRole={role} accessibilityState={{ checked }}
      accessibilityLabel={detail ? `${label} · ${detail}` : label} onPress={select}
      style={[styles.homeDisplayOption, checked && { backgroundColor: colors.brandBackground }]}>
      <View style={styles.fill}>
        <Text style={[styles.label, { color: colors.ink }]}>{label}</Text>
        {!!detail && <Text numberOfLines={1} style={[styles.caption, { color: colors.muted }]}>{detail}</Text>}
      </View>
      {checked && <Text accessible={false} style={[styles.label, { color: colors.accent }]}>✓</Text>}
    </Pressable>
  );
  const title = mobileMessage(locale, search ? "home.searchFilters" : "home.display");
  return <Modal visible transparent animationType="none" statusBarTranslucent onRequestClose={onClose}>
    <View style={styles.sheetRoot}>
      <Pressable accessibilityRole="button" accessibilityLabel={mobileMessage(locale, "common.cancel")} onPress={onClose} style={styles.modalBackdrop} />
      <SafeAreaView accessibilityViewIsModal edges={["bottom", "left", "right"]}
        style={[styles.optionSheet, { backgroundColor: colors.surface, borderColor: colors.border }]}>
        <Text accessibilityRole="header" style={[styles.title, { color: colors.ink }]}>{title}</Text>
        <ScrollView style={{ maxHeight: Math.floor(height * 0.62) }}>
          <Text accessibilityRole="header" style={[styles.listSectionTitle, { color: colors.muted }]}>{mobileMessage(locale, "home.display.projects")}</Text>
          {onCreateProject && <Action label={mobileMessage(locale, "newTask.createProject")} onPress={onCreateProject} colors={colors} compact />}
          {option("all-projects", mobileMessage(locale, "home.display.allProjects"), display.projectFilter === "all",
            () => onChange({ ...display, projectFilter: "all" }), "checkbox")}
          {projectChoices.map(project => {
            const choice = option(project.key, project.label, display.projectFilter !== "all" && display.projectFilter.includes(project.key),
              () => updateProject(project.key), "checkbox", project.path);
            const profile = onEditProject && project.key.startsWith("project:") && client.projectApi?.(project.key.slice("project:".length));
            return profile && onEditProject ? <View key={project.key} style={{ flexDirection: "row", alignItems: "center" }}>
              <MobileProjectSettingsButton api={profile} colors={colors} locale={locale} onOpen={onEditProject} />
              <View style={styles.fill}>{choice}</View>
            </View> : choice;
          })}
          <Text accessibilityRole="header" style={[styles.listSectionTitle, { color: colors.muted }]}>{mobileMessage(locale, "home.display.agent")}</Text>
          {option("all-agents", mobileMessage(locale, "home.display.allAgents"), !selectedBackends.length,
            () => onChange({ ...display, backendId: null }), "checkbox")}
          {state.owner?.backends.map(backend => option(`agent:${backend.backendId}`, backend.displayName || backend.backendId,
            selectedBackends.includes(backend.backendId),
            () => onChange({ ...display, backendId: toggleTaskBackend(display.backendId, backend.backendId) ?? null }), "checkbox"))}
          <Text accessibilityRole="header" style={[styles.listSectionTitle, { color: colors.muted }]}>{mobileMessage(locale, "home.display.source")}</Text>
          {option("hide-scheduled", mobileMessage(locale, "home.display.hideScheduled"), !!display.hideScheduledTasks,
            () => onChange({ ...display, hideScheduledTasks: !display.hideScheduledTasks }), "checkbox")}
          {option("hide-messaging", mobileMessage(locale, "home.display.hideMessaging"), !!display.hideMessagingTasks,
            () => onChange({ ...display, hideMessagingTasks: !display.hideMessagingTasks }), "checkbox")}
          {option("hide-children", mobileMessage(locale, "home.display.hideChildren"), !!display.hideTaskCreated,
            () => onChange({ ...display, hideTaskCreated: !display.hideTaskCreated }), "checkbox")}
          <Text accessibilityRole="header" style={[styles.listSectionTitle, { color: colors.muted }]}>{mobileMessage(locale, "home.display.creators")}</Text>
          {option("all-creators", mobileMessage(locale, "home.display.allCreators"), !display.creators,
            () => onChange({ ...display, creators: undefined }), "checkbox")}
          {option("no-creators", mobileMessage(locale, "home.display.noCreators"), display.creators === "none",
            () => onChange({ ...display, creators: display.creators === "none" ? undefined : "none" }), "checkbox")}
          {creators.map(({ identity, name, device }) => option(`creator:${taskCreatorKey(identity)}`, name,
            typeof display.creators === "object" && display.creators.some(item => taskCreatorKey(item) === taskCreatorKey(identity)),
            () => onChange({ ...display, creators: toggleTaskCreator(display.creators, identity) }), "checkbox", device))}
          <Text accessibilityRole="header" style={[styles.listSectionTitle, { color: colors.muted }]}>{mobileMessage(locale, "home.display.plugins")}</Text>
          {option("all-sources", mobileMessage(locale, "home.display.allSources"), !display.taskSource,
            () => onChange({ ...display, taskSource: undefined }), "checkbox")}
          {(["ordinary", "plugins"] as const).map(kind => option(`sources:${kind}`,
            mobileMessage(locale, kind === "ordinary" ? "home.display.ordinary" : "home.display.pluginsOnly"), display.taskSource === kind,
            () => onChange({ ...display, taskSource: display.taskSource === kind ? undefined : kind }), "checkbox"))}
          {[...plugins].map(([installationId, name]) => option(`plugin:${installationId}`, name,
            typeof display.taskSource === "object" && display.taskSource.some(item =>
              item.profileScope === profileScope && item.installationId === installationId),
            () => onChange({ ...display, taskSource: toggleTaskPlugin(display.taskSource, { profileScope, installationId }) }),
            "checkbox", installationId.slice(0, 8)))}
          <Text accessibilityRole="header" style={[styles.listSectionTitle, { color: colors.muted }]}>{mobileMessage(locale, "home.display.lastActivity")}</Text>
          {MOBILE_HOME_ACTIVITY_FILTERS.map(range => option(`range:${range}`, mobileMessage(locale, `home.display.activity.${range}`),
            display.lastActivity === range, () => onChange({ ...display, lastActivity: range })))}
          {!search && <>
            <Text accessibilityRole="header" style={[styles.listSectionTitle, { color: colors.muted }]}>{mobileMessage(locale, "home.display.sort")}</Text>
            {MOBILE_HOME_TASK_SORTS.map(sortBy => option(`sort:${sortBy}`, mobileMessage(locale,
              sortBy === "activity" ? "home.searchSort.activityDesc" : `home.display.sort.${sortBy}`),
            display.sortBy === sortBy, () => onChange({ ...display, sortBy })))}
            <Text accessibilityRole="header" style={[styles.listSectionTitle, { color: colors.muted }]}>{mobileMessage(locale, "home.display.projectOrder")}</Text>
            {option("project-order-activity", mobileMessage(locale, "home.display.projectOrderActivity"), display.projectOrder === "activity",
              () => onChange({ ...display, projectOrder: "activity" }))}
            {option("project-order-manual", mobileMessage(locale, "home.display.projectOrderManual"), display.projectOrder === "manual",
              () => onChange({ ...display, projectOrder: "manual" }))}
          </>}
        </ScrollView>
        <View style={styles.actionRow}>
          <Action label={mobileMessage(locale, "home.display.reset")} colors={colors} compact disabled={!hasMobileHomeDisplayFilters(display)}
            onPress={() => onChange(resetMobileHomeFilters(display))} />
          <Action label={mobileMessage(locale, "common.close")} colors={colors} compact onPress={onClose} />
        </View>
      </SafeAreaView>
    </View>
  </Modal>;
}

function MobileInputHandoffHomeEntry({ colors, state, locale, onOpen }: ScreenProps & { readonly onOpen: (sessionId: string) => void }) {
  const api = client.inputHandoffTasksApi?.();
  return api ? <MobileInputHandoffTasks key={api.ownerKey} api={api} sessions={state.owner?.sessions ?? []} colors={colors} locale={locale} onOpen={onOpen} /> : null;
}

function HomeMenu({ visible, colors, state, locale, onClose, onClosed, onMountedChange, onSearch, onAutomations, onExtensions, onPartnerResources, onPartners, onPartnerChats, onSwitch, onSettings, onDevices }: ScreenProps & {
  visible: boolean; onClose: () => void; onClosed: () => void; onMountedChange: (mounted: boolean) => void;
  onSearch: () => void; onAutomations: () => void; onExtensions: () => void; onPartnerResources: () => void; onPartners: () => void; onPartnerChats: () => void;
  onSwitch: () => void; onSettings: () => void; onDevices: () => void;
}) {
  const { width } = useWindowDimensions();
  const closeRef = useRef<View>(null);
  return <MobileDrawer visible={visible} width={Math.min(380, width * 0.84)} backgroundColor={colors.surface}
    borderColor={colors.border} onClose={onClose} onClosed={onClosed} onMountedChange={onMountedChange}
    initialFocusRef={closeRef} locale={locale} testID="home.drawer">
      <SafeAreaView style={styles.homeDrawer} edges={["top", "bottom", "left"]}>
        <View style={styles.drawerHeading}>
          <View style={styles.drawerTitleRow}><View style={styles.fill}>
            <Text accessibilityRole="header" style={[styles.title, { color: colors.ink }]} numberOfLines={2}>
              {state.node?.displayName || mobileMessage(locale, "home.menu.nodeFallback")}
            </Text>
            {state.origin ? <Text style={[styles.caption, { color: colors.muted }]} numberOfLines={2}>{state.origin}</Text> : null}
          </View>
            <Pressable ref={closeRef} accessibilityRole="button" accessibilityLabel={mobileMessage(locale, "home.menu.close")}
              onPress={onClose} style={styles.drawerClose}>
              <Text style={[styles.headerIcon, { color: colors.ink }]}>×</Text>
            </Pressable>
          </View>
        </View>
        <MenuRow label={mobileMessage(locale, "common.search")} description={mobileMessage(locale, "home.menu.searchDescription")}
          onPress={onSearch} colors={colors} />
        <MenuRow label={mobileMessage(locale, "home.menu.automations")}
          description={mobileMessage(locale, "home.menu.automationsDescription")} onPress={onAutomations} colors={colors} />
        <MenuRow label={mobileMessage(locale, "extension.title")}
          description={mobileMessage(locale, "extension.menuDescription")} onPress={onExtensions} colors={colors} />
        <MenuRow label={mobileMessage(locale, "partnerResource.title")}
          description={mobileMessage(locale, "partnerResource.menuDescription")} onPress={onPartnerResources} colors={colors} />
        <MenuRow label={mobileMessage(locale, "partnerDirectory.title")}
          description={mobileMessage(locale, "partnerDirectory.menuDescription")} onPress={onPartners} colors={colors} />
        <MenuRow label={mobileMessage(locale, "partner.title")}
          description={mobileMessage(locale, "partner.menuDescription")} onPress={onPartnerChats} colors={colors} />
        <MenuRow label={mobileMessage(locale, "home.menu.switch")} description={mobileMessage(locale, "home.menu.switchDescription")}
          onPress={onSwitch} colors={colors} />
        <MenuRow label={mobileMessage(locale, "common.devices")} description={mobileMessage(locale, "home.menu.devicesDescription")}
          onPress={onDevices} colors={colors} />
        <MenuRow label={mobileMessage(locale, "settings.title")} description={mobileMessage(locale, "home.menu.settingsDescription")}
          onPress={onSettings} colors={colors} />
        <View style={styles.drawerSpacer} />
      </SafeAreaView>
  </MobileDrawer>;
}

function MenuRow({ label, description, onPress, colors, disabled = false }: {
  label: string; description?: string; onPress: () => void; colors: Colors; disabled?: boolean;
}) {
  return <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled }}
    disabled={disabled} onPress={onPress}
    style={[styles.menuRow, { borderColor: colors.border }, disabled && styles.disabled]}>
    <View style={styles.fill}>
      <Text style={[styles.label, { color: colors.ink }]}>{label}</Text>
      {description && <Text style={[styles.caption, { color: colors.muted }]}>{description}</Text>}
    </View>
    <Text style={[styles.chevron, { color: colors.muted }]}>›</Text>
  </Pressable>;
}

function ConnectionsScreen({ colors, state, locale, onBack, onSwitch }: ScreenProps & { onBack: () => void; onSwitch: () => void }) {
  const [localError, setLocalError] = useState("");
  const currentConnectionId = state.saved.find((profile) => profile.profileId === state.activeProfileId)?.connectionId;
  const logout = (connectionId: string, name: string) => Alert.alert(
    mobileMessage(locale, "connections.logoutTitle", { name }),
    mobileMessage(locale, "connections.logoutBody"),
    [{ text: mobileMessage(locale, "common.cancel"), style: "cancel" },
      { text: mobileMessage(locale, "common.logOut"), style: "destructive", onPress: () => {
      setLocalError("");
      void client.logoutConnection(connectionId).catch((error) => setLocalError(errorText(error, locale)));
    } }]
  );
  const forget = (profile: SavedMobileConnection) => Alert.alert(
    mobileMessage(locale, "connections.forgetTitle", { name: profile.displayName }),
    mobileMessage(locale, "connections.forgetBody"),
    [{ text: mobileMessage(locale, "common.cancel"), style: "cancel" },
      { text: mobileMessage(locale, "common.forget"), style: "destructive", onPress: () => {
      setLocalError("");
      void client.forgetConnection(profile).catch((error) => setLocalError(errorText(error, locale)));
    } }]
  );
  return <ScrollView contentContainerStyle={styles.screen} keyboardShouldPersistTaps="handled">
    <Back label="Joko" accessibilityLabel={mobileMessage(locale, "common.backTo", { label: "Joko" })}
      onPress={onBack} colors={colors} />
    <Text style={[styles.title, { color: colors.ink }]}>{mobileMessage(locale, "connections.title")}</Text>
    <Text style={[styles.description, { color: colors.muted }]}>{mobileMessage(locale, "connections.description")}</Text>
    <Text style={[styles.section, { color: colors.muted }]}>{mobileMessage(locale, "connections.currentNode")}</Text>
    <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
      <Text style={[styles.label, { color: colors.ink }]}>{state.node?.displayName || mobileMessage(locale, "connections.nodeFallback")}</Text>
      <Text selectable style={[styles.caption, { color: colors.muted }]}>{state.origin || mobileMessage(locale, "connections.addressUnavailable")}</Text>
      <Text style={[styles.caption, { color: colors.muted }]}>{mobileMessage(locale, state.status === "connected"
        ? "connections.state.connected" : state.status === "connecting" ? "settings.connection.reconnecting" : "settings.connection.offline")}</Text>
      <Action label={mobileMessage(locale, "connections.switch")} colors={colors} onPress={onSwitch} />
    </View>
    {state.automaticProfileId && <View style={[styles.notice, { backgroundColor: colors.surface, borderColor: colors.border }]}>
      <View style={styles.fill}><Text style={[styles.caption, { color: colors.muted }]}>{mobileMessage(locale, "connection.automaticEntry")}</Text>
        <Text style={[styles.label, { color: colors.ink }]}>{state.saved.find((profile) => profile.profileId === state.automaticProfileId)?.displayName
          || mobileMessage(locale, "connection.missingSaved")}</Text></View>
      <Action label={mobileMessage(locale, "common.turnOff")} compact colors={colors} disabled={state.busy}
        onPress={() => void client.disableAutomaticEntry().catch((error) => setLocalError(errorText(error, locale)))} />
    </View>}
    {!state.automaticProfileId && state.status === "connected" && <Action label={mobileMessage(locale, "connections.useCurrentAutomatically")} colors={colors}
      onPress={() => void client.setAutomaticEntryForActive(true).catch((error) => setLocalError(errorText(error, locale)))} />}
    <Text style={[styles.section, { color: colors.muted }]}>{mobileMessage(locale, "connections.savedOnPhone")}</Text>
    {state.saved.map((profile) => <View key={profile.profileId} style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
      <View style={styles.statusTitle}><Text style={[styles.label, { color: colors.ink }]}>{profile.displayName}</Text>
        {profile.profileId === state.activeProfileId && <Text style={[styles.badge, { color: colors.ink, backgroundColor: colors.brandBackground }]}>{mobileMessage(locale, "common.current")}</Text>}</View>
      <Text selectable style={[styles.caption, { color: colors.muted }]}>{profile.origin}</Text>
      <Text selectable style={[styles.caption, { color: colors.muted }]}>{mobileMessage(locale, "connections.profile", { id: profile.profileId })}</Text>
      <SavedPendingOperations profile={profile} colors={colors} locale={locale} />
      <Action label={mobileMessage(locale, "connections.forgetLocally")} colors={colors} danger disabled={state.busy} onPress={() => forget(profile)} />
    </View>)}
    <Text style={[styles.section, { color: colors.muted }]}>{mobileMessage(locale, "connections.issuedByNode")}</Text>
    {(state.owner?.connections ?? []).map((connection) => {
      const device = state.owner?.devices.find((candidate) => candidate.deviceId === connection.deviceId);
      const name = connection.displayName || device?.displayName || mobileMessage(locale, "connections.fallbackName");
      return <View key={connection.connectionId} style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
        <View style={styles.statusTitle}><Text style={[styles.label, { color: colors.ink }]}>{name}</Text>
          {connection.connectionId === currentConnectionId && <Text style={[styles.badge, { color: colors.ink, backgroundColor: colors.brandBackground }]}>{mobileMessage(locale, "common.current")}</Text>}</View>
        <Text style={[styles.caption, { color: colors.muted }]}>{connectionStateLabel(connection.state, locale)} · {device?.platform
          || mobileMessage(locale, "common.unknownPlatform")}</Text>
        <Text selectable style={[styles.caption, { color: colors.muted }]}>{mobileMessage(locale, "connections.connection", { id: connection.connectionId })}</Text>
        {connection.state === ConnectionState.CONNECTED && <Action label={mobileMessage(locale, "common.logOut")} colors={colors} danger disabled={state.busy || state.status !== "connected"}
          onPress={() => logout(connection.connectionId, name)} />}
      </View>;
    })}
    <PendingReceipts items={state.pending.filter((item) => item.kind === "logout")} colors={colors}
      locale={locale} disabled={state.status !== "connected"} onError={setLocalError} />
    {(localError || state.error) && <Banner text={localError || state.error || ""} colors={colors} />}
  </ScrollView>;
}

function DevicesScreen({ colors, state, locale, onBack, onDevice, wake }: ScreenProps & {
  wake: ReturnType<typeof useMobileDeviceWake>;
  onBack: () => void; onDevice: (deviceId: string) => void;
}) {
  const devices = state.owner?.devices ?? [];
  const currentDeviceId = state.saved.find((profile) => profile.profileId === state.activeProfileId)?.deviceId;
  return <View style={styles.fill}>
    <View style={styles.stackHeader}>
      <Back label="Joko" accessibilityLabel={mobileMessage(locale, "common.backTo", { label: "Joko" })}
        onPress={onBack} colors={colors} />
      <Text style={[styles.title, { color: colors.ink }]}>{mobileMessage(locale, "common.devices")}</Text>
    </View>
    {state.status !== "connected" && <View style={[styles.connectionNotice, { backgroundColor: colors.surface, borderColor: colors.border }]}>
      <View style={[styles.statusDot, { backgroundColor: state.status === "connecting" ? colors.accent : colors.negative }]} />
      <Text style={[styles.caption, styles.fill, { color: colors.muted }]}>{mobileMessage(locale, "devices.reconnecting")}</Text>
    </View>}
    <FlatList data={devices} keyExtractor={(device) => device.deviceId} contentContainerStyle={styles.list}
      refreshing={wake.refreshing} onRefresh={wake.refresh}
      ListEmptyComponent={<Centered label={mobileMessage(locale, "devices.empty")} colors={colors} />}
      renderItem={({ item: device }) => {
        const presence = wake.status(device.deviceId)?.status === DevicePeerWakeStatus.ONLINE ? DevicePresenceState.ONLINE : device.presence;
        return <View><Pressable accessibilityRole="button" accessibilityLabel={mobileMessage(locale, "devices.open", { name: device.displayName })}
          onPress={() => onDevice(device.deviceId)} style={[styles.row, { backgroundColor: colors.surface, borderColor: colors.border }]}>
          <View style={styles.fill}>
            <View style={styles.statusTitle}>
              <Text style={[styles.label, { color: colors.ink }]}>{device.displayName}</Text>
              {device.deviceId === currentDeviceId && <Text style={[styles.badge, { color: colors.ink, backgroundColor: colors.brandBackground }]}>{mobileMessage(locale, "devices.thisPhone")}</Text>}
            </View>
            <Text style={[styles.caption, { color: colors.muted }]}>{deviceStatusLabel(device.revoked, presence, locale)} · {device.platform
              || mobileMessage(locale, "common.unknownPlatform")}</Text>
          </View>
          <Text style={[styles.chevron, { color: colors.muted }]}>›</Text>
        </Pressable>
        {!device.revoked && <DeviceWakeAction action={wake} deviceId={device.deviceId} deviceName={device.displayName} colors={colors} locale={locale} compact />}</View>;
      }} />
  </View>;
}

function DeviceScreen({ colors, state, locale, deviceId, onBack, onRemoteDesktop, onOpenTerminal, wake }: ScreenProps & {
  wake: ReturnType<typeof useMobileDeviceWake>;
  deviceId: string; onBack: () => void; onRemoteDesktop: () => void; onOpenTerminal: (title: string) => void;
}) {
  const [localError, setLocalError] = useState("");
  const device = state.owner?.devices.find((candidate) => candidate.deviceId === deviceId);
  const activeProfile = state.saved.find((profile) => profile.profileId === state.activeProfileId);
  const activeDeviceId = activeProfile?.deviceId;
  const [piOwner, setPiOwner] = useState<string>();
  const [piOpen, setPiOpen] = useState<string>();
  const piRoute = state.status === "connected" && activeProfile && device?.kind === DeviceKind.DESKTOP && !device.revoked
    ? JSON.stringify([activeProfile.profileId, activeProfile.connectionId, activeProfile.origin, activeProfile.entryId, activeProfile.endpointPublicKey,
      state.owner?.generation.toString(), deviceId, device.version?.revision?.value.toString()]) : undefined;
  useEffect(() => {
    if (!piRoute || !activeProfile?.profileId) return;
    const lifetime = new AbortController();
    void client.readPiReleaseSettings(activeProfile.profileId, lifetime.signal, deviceId).then(receipt => {
      if (!lifetime.signal.aborted && receipt.isCurrent()) setPiOwner(piRoute);
    }).catch(() => { if (!lifetime.signal.aborted) setPiOwner(undefined); });
    return () => lifetime.abort();
  }, [activeProfile?.profileId, deviceId, piRoute]);
  if (!device) return <View style={styles.screen}><Back label={mobileMessage(locale, "common.devices")} onPress={onBack} colors={colors}
    accessibilityLabel={mobileMessage(locale, "common.backTo", { label: mobileMessage(locale, "common.devices") })} />
    <Text style={[styles.description, { color: colors.muted }]}>{mobileMessage(locale, "devices.missing")}</Text></View>;
  const revoke = () => Alert.alert(
    mobileMessage(locale, "devices.revokeTitle", { name: device.displayName }),
    mobileMessage(locale, "devices.revokeBody"),
    [{ text: mobileMessage(locale, "common.cancel"), style: "cancel" },
      { text: mobileMessage(locale, "common.revokeDevice"), style: "destructive", onPress: () => {
      setLocalError("");
      void client.revokeDevice(device.deviceId).catch((error) => setLocalError(errorText(error, locale)));
    } }]
  );
  return <ScrollView contentContainerStyle={styles.screen}>
    <Back label={mobileMessage(locale, "common.devices")} onPress={onBack} colors={colors}
      accessibilityLabel={mobileMessage(locale, "common.backTo", { label: mobileMessage(locale, "common.devices") })} />
    <Text style={[styles.title, { color: colors.ink }]}>{device.displayName}</Text>
    <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
      <InformationRow label={mobileMessage(locale, "common.status")} value={deviceStatusLabel(device.revoked,
        wake.status(deviceId)?.status === DevicePeerWakeStatus.ONLINE ? DevicePresenceState.ONLINE : device.presence, locale)} colors={colors} />
      <InformationRow label={mobileMessage(locale, "devices.kind")} value={deviceKindLabel(device.kind, locale)} colors={colors} />
      <InformationRow label={mobileMessage(locale, "common.platform")} value={device.platform || mobileMessage(locale, "common.unknown")} colors={colors} />
      <InformationRow label={mobileMessage(locale, "settings.appVersion")} value={device.appVersion || mobileMessage(locale, "common.unknown")} colors={colors} />
      <InformationRow label={mobileMessage(locale, "devices.lastSeen")} value={timestampLabel(device.lastSeenAt, locale)} colors={colors} />
      <InformationRow label={mobileMessage(locale, "settings.deviceId")} value={device.deviceId} colors={colors} selectable />
    </View>
    {device.kind === DeviceKind.DESKTOP && !device.revoked && <Action label={mobileRemoteDesktopCopy(locale).title}
      colors={colors} disabled={state.status !== "connected"} onPress={onRemoteDesktop} />}
    {activeProfile && device.kind === DeviceKind.DESKTOP && !device.revoked && <Action label={locale === "zh-CN" ? "打开终端" : "Open terminal"} colors={colors}
      disabled={state.status !== "connected"} onPress={() => onOpenTerminal(device.displayName)} />}
    {piRoute && piOwner === piRoute && activeProfile && <>
      <Action label={locale === "zh-CN" ? "Pi 版本" : "Pi versions"} colors={colors} onPress={() => setPiOpen(piOpen === piRoute ? undefined : piRoute)} />
      {piOpen === piRoute && <PiReleaseForComputer key={piRoute} profile={activeProfile} client={client} colors={colors} zh={locale === "zh-CN"}
        targetDeviceId={deviceId} />}
    </>}
    {!device.revoked && (device.kind === DeviceKind.DESKTOP || device.kind === DeviceKind.SERVICE) &&
      <DeviceWakeAction action={wake} deviceId={deviceId} deviceName={device.displayName} colors={colors} locale={locale} />}
    {device.deviceId === activeDeviceId
      ? <Text style={[styles.description, { color: colors.muted }]}>{mobileMessage(locale, "devices.currentConnection")}</Text>
      : !device.revoked && <Action label={mobileMessage(locale, "common.revokeDevice")} colors={colors} danger
        disabled={state.busy || state.status !== "connected"} onPress={revoke} />}
    <PendingReceipts items={state.pending.filter((item) => item.kind === "revoke" && item.targetDeviceId === device.deviceId)}
      colors={colors} locale={locale} disabled={state.status !== "connected"} onError={setLocalError} />
    {(localError || state.error) && <Banner text={localError || state.error || ""} colors={colors} />}
  </ScrollView>;
}

function DeviceWakeAction({ action, deviceId, deviceName, colors, locale, compact = false }: {
  action: ReturnType<typeof useMobileDeviceWake>; deviceId: string; deviceName: string; colors: Colors; locale: MobileSupportedLocale; compact?: boolean;
}) {
  const availability = action.status(deviceId);
  if ((!availability && (compact || !action.unsupported)) || availability?.status === DevicePeerWakeStatus.ONLINE) return null;
  const chinese = locale === "zh-CN";
  const status = availability?.status;
  const description = availability?.needsUpdate ? (chinese ? "请更新在线节点后查询原唤醒请求。" : "Update the online node to check the original wake request.")
    : availability?.timedOut ? (chinese ? `等待「${deviceName}」上线已超时。` : `Timed out waiting for ${deviceName} to come online.`)
    : availability?.missing && availability.canWake ? (chinese ? "节点尚未收到原唤醒请求。" : "The node has no record of this wake request.")
    : status === DevicePeerWakeStatus.SENT ? (chinese ? "已发出唤醒请求，等待电脑上线。" : "Wake packet sent. Waiting for the computer to come online.")
    : status === DevicePeerWakeStatus.PROFILE_UNAVAILABLE ? (chinese ? "电脑上线后才能取得唤醒资料。" : "The computer must connect before its wake profile is available.")
    : status === DevicePeerWakeStatus.NO_SAME_NETWORK_RELAY ? (chinese ? "没有同一局域网的在线代理。" : "There is no online relay on the same local network.")
    : status === DevicePeerWakeStatus.RATE_LIMITED ? (chinese ? "请求过于频繁，请稍后再试。" : "Wake requests are temporarily limited.")
    : status === DevicePeerWakeStatus.OUTCOME_UNKNOWN ? (chinese ? "唤醒结果未确认。" : "The wake outcome is unconfirmed.")
    : status === DevicePeerWakeStatus.FAILED ? (chinese ? "唤醒请求未能发送。" : "The wake packet could not be sent.")
    : action.unsupported ? (chinese ? "请更新在线节点后使用唤醒。" : "Update the online node to use Wake-on-LAN.") : undefined;
  const label = availability?.checking ? (chinese ? "正在查询" : "Checking")
    : availability?.busy ? (chinese ? "正在唤醒" : "Waking")
    : status === DevicePeerWakeStatus.OUTCOME_UNKNOWN ? (chinese ? "查询原唤醒请求" : "Check wake request")
    : availability?.missing ? (chinese ? "重试原唤醒请求" : "Retry wake request") : (chinese ? "唤醒电脑" : "Wake computer");
  return <View style={styles.actionRow}>
    {description && <Text accessibilityLiveRegion="polite" style={[styles.caption, styles.fill, { color: colors.muted }]}>{description}</Text>}
    {availability?.timedOut && !compact && <Action compact colors={colors} disabled={action.refreshing}
      label={mobileMessage(locale, "common.refresh")} onPress={action.refresh} />}
    {(availability?.canWake || availability?.busy) && <Action compact={compact} colors={colors} disabled={availability.busy}
      label={label} accessibilityLabel={deviceName ? `${label} · ${deviceName}` : label}
      onPress={() => void action.wake(deviceId)} />}
  </View>;
}

function PendingReceipts({ items, colors, locale, disabled = false, onError }: {
  items: MobileClient["state"]["pending"]; colors: Colors; locale: MobileSupportedLocale;
  disabled?: boolean; onError: (message: string) => void;
}) {
  return <>{items.map((item) => <View key={item.operationId} style={styles.pendingReceipt}>
    <Text style={[styles.warning, { color: colors.negative }]}>
      {mobileMessage(locale, item.state === "unknown" ? "receipt.resultUnknown" : "receipt.awaiting")} · {item.operationId}
    </Text>
    <View style={styles.actionRow}>
      <Action label={mobileMessage(locale, "receipt.check")} compact colors={colors} disabled={disabled}
        onPress={() => void client.reconcile().catch((error) => onError(errorText(error, locale)))} />
      {item.state === "unknown" && item.kind !== "create" && <Action label={mobileMessage(locale, "receipt.verify")} compact colors={colors}
        disabled={disabled} onPress={() => Alert.alert(
        mobileMessage(locale, "receipt.clearTitle"),
        mobileMessage(locale, "receipt.clearBody"),
        [{ text: mobileMessage(locale, "receipt.keepChecking"), style: "cancel" },
          { text: mobileMessage(locale, "receipt.verify"), onPress: () => {
          void client.dismissUnconfirmed(item.operationId).catch((error) => onError(errorText(error, locale)));
        } }]
      )} />}
    </View>
  </View>)}</>;
}

function SavedPendingOperations({ profile, colors, locale }: {
  profile: SavedMobileConnection; colors: Colors; locale: MobileSupportedLocale;
}) {
  if (profile.pendingOperations.length === 0) return null;
  return <Text accessibilityRole="alert" selectable style={[styles.warning, { color: colors.negative, paddingHorizontal: 0 }]}>
    {mobileMessage(locale, "connection.retainedOperations", {
      count: profile.pendingOperations.length,
      ids: profile.pendingOperations.map((item) => item.operationId).join(", ")
    })}
  </Text>;
}

function NativeSessionPicker({ browser, colors, locale, disabled, onOpened }: {
  browser: MobileNativeSessionBrowser; colors: Colors; locale: MobileSupportedLocale; disabled: boolean; onOpened: () => void;
}) {
  const [rows, setRows] = useState<readonly NativeSessionCandidate[]>();
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(30);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const flight = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => flight.current?.abort(), []);
  const run = async (action: (signal: AbortSignal) => Promise<void>) => {
    if (disabled || flight.current) return;
    const controller = new AbortController();
    flight.current = controller;
    setBusy(true); setError("");
    try { await action(controller.signal); }
    catch (failure) { if (!controller.signal.aborted) setError(errorText(failure, locale)); }
    finally { flight.current = undefined; if (!controller.signal.aborted) setBusy(false); }
  };
  const filtered = rows?.filter(row => (row.name + " " + row.nativeSessionId).toLowerCase().includes(query.trim().toLowerCase()));
  return <View style={styles.field}>
    <Action label={mobileMessage(locale, rows ? "common.refresh" : "newTask.nativeBrowse")} compact colors={colors} disabled={disabled || busy}
      onPress={() => void run(async signal => {
        setRows(undefined); setLimit(30);
        const result = await browser.list(signal);
        if (!signal.aborted) setRows(result);
      })} />
    {rows && <Action label={mobileMessage(locale, "common.cancel")} compact colors={colors} disabled={busy}
      onPress={() => { setRows(undefined); setQuery(""); setError(""); }} />}
    {!!rows?.length && <Field label={mobileMessage(locale, "common.search")} placeholder="" value={query} colors={colors}
      onChange={value => { setQuery(value); setLimit(30); }} />}
    {filtered?.length === 0 && <Text style={{ color: colors.muted }}>{mobileMessage(locale, "newTask.nativeEmpty")}</Text>}
    {filtered?.slice(0, limit).map(row => {
      const bound = !!row.boundSessionId, ready = row.state === NativeSessionCandidateState.READY && browser.canAttach;
      const name = row.name || row.nativeSessionId || mobileMessage(locale, "common.unknown");
      const action = bound ? "newTask.nativeOpen" : row.externalHistory ? "newTask.nativeCopy" : "newTask.nativeAttach";
      return <View key={row.nativeReference}>
        <Action label={mobileMessage(locale, action, { name })} compact colors={colors} disabled={disabled || busy || (!bound && !ready)}
          onPress={() => void run(async signal => { await browser.open(row, signal); onOpened(); })} />
        <Text style={[styles.caption, { color: colors.muted }]}>{[
          row.nativeSessionId, mobileMessage(locale, "newTask.nativeMessages", { count: row.messageCount.toString() }),
          row.modifiedAt && timestampLabel(row.modifiedAt, locale), !bound && !ready && mobileMessage(locale, "common.unavailable")
        ].filter(Boolean).join(" · ")}</Text>
      </View>;
    })}
    {filtered && filtered.length > limit && <Action label={mobileMessage(locale, "common.more")} compact colors={colors}
      onPress={() => setLimit(value => value + 30)} />}
    {!!error && <Banner text={error} colors={colors} />}
  </View>;
}

function incomingShareBindingKey(state: MobileClient["state"]): string | undefined {
  const { activeProfileId, owner, saved } = state;
  if (state !== client.state || state.status !== "connected" || state.busy || state.taskSource?.kind === "joined"
    || !activeProfileId || !owner?.generation || saved.some(item => item.credentialState === "checking")) return;
  const matches = saved.filter(item => item.profileId === activeProfileId);
  const profile = matches.length === 1 ? matches[0] : undefined;
  if (!profile || profile.credentialState !== "available" || profile.serverId !== state.node?.serverId
    || profile.serverId !== owner.server?.serverId) return;
  const connections = owner.connections.filter(item => item.connectionId === profile.connectionId || item.connectionProfileId === activeProfileId);
  const devices = owner.devices.filter(item => item.deviceId === profile.deviceId);
  const connection = connections.length === 1 ? connections[0] : undefined;
  const device = devices.length === 1 ? devices[0] : undefined;
  if (!connection || connection.connectionId !== profile.connectionId || connection.connectionProfileId !== activeProfileId
    || connection.deviceId !== profile.deviceId || connection.state !== ConnectionState.CONNECTED
    || !device || device.kind !== DeviceKind.MOBILE || device.revoked || !device.connectionIds.includes(profile.connectionId)) return;
  // This owner key includes the live connection epoch, even after switching A → B → A.
  const epoch = client.sessionAttentionOwnerKey();
  return epoch && JSON.stringify([epoch, activeProfileId, profile.serverId, profile.connectionId, profile.deviceId,
    profile.endpointPublicKey ?? profile.origin]);
}

export function NewTaskScreen({ colors, state, locale, onBack, onCreated, onImportedExistingTask, onImportedPartnerGroup,
  showIncomingShareEmpty, voiceSurfaceActive = true, shortcutLaunch, onShortcutLaunchConsumed }: ScreenProps & {
  onBack: () => void; onCreated: () => void; onImportedExistingTask: () => void;
  onImportedPartnerGroup?: (groupId: string, network?: boolean) => void;
  showIncomingShareEmpty: boolean;
  voiceSurfaceActive?: boolean;
  shortcutLaunch?: ShortcutLaunchComposerRequest;
  onShortcutLaunchConsumed?: (nonce: string) => void;
}) {
  const incomingShareState = useSyncExternalStore(
    (listener) => mobileIncomingShare.subscribe(listener),
    () => mobileIncomingShare.snapshot
  );
  const incomingPartnerShards = useSyncExternalStore(
    (listener) => partnerRoster.subscribe(listener),
    () => partnerRoster.snapshot
  );
  const incomingGroupShards = useSyncExternalStore(
    (listener) => partnerGroupRoster.subscribe(listener),
    () => partnerGroupRoster.snapshot
  );
  const initialIdentity = state.activeProfileId ? { profileId: state.activeProfileId } : undefined;
  const initialDraft = initialIdentity ? mobileNewTaskDrafts.readSync(initialIdentity) : null;
  const [draft, setDraft] = useState<MobileNewTaskEditableDraft>(() => ({
    targetId: initialDraft?.targetId ?? "",
    name: initialDraft?.name ?? "",
    input: initialDraft?.input ?? emptyMobileComposerDraft(),
    ...(initialDraft?.worktree ? { worktree: initialDraft.worktree } : {}),
    ...(initialDraft?.taskModelGroup ? { taskModelGroup: initialDraft.taskModelGroup } : {}),
    ...(initialDraft?.collaboration ? { collaboration: initialDraft.collaboration } : {})
  }));
  const [composerSelection, setComposerSelection] = useState<MobileComposerSelection>(() => ({
    start: initialDraft?.input.text.length ?? 0,
    end: initialDraft?.input.text.length ?? 0
  }));
  const [loadedProfileId, setLoadedProfileId] = useState<string | undefined>();
  const [draftReady, setDraftReady] = useState(false);
  const [pairedHydration, setPairedHydration] = useState<string>();
  const [error, setError] = useState("");
  const [incomingShareNotice, setIncomingShareNotice] = useState("");
  const [newObjectiveVisible, setNewObjectiveVisible] = useState(false);
  const [newCollaborationVisible, setNewCollaborationVisible] = useState(false);
  const [incomingDestinationKind, setIncomingDestinationKind] = useState<"new_task" | "existing_task" | "partner" | "partner_group">("new_task");
  const [incomingSessionId, setIncomingSessionId] = useState<string>();
  const [incomingPartnerId, setIncomingPartnerId] = useState<string>();
  const [incomingGroupId, setIncomingGroupId] = useState<string>();
  const [incomingSwitchingProfileId, setIncomingSwitchingProfileId] = useState<string>();
  const incomingSwitchInFlight = useRef(false);
  const [incomingSessionSearch, setIncomingSessionSearch] = useState("");
  const [incomingSelectingTask, setIncomingSelectingTask] = useState(false);
  const incomingSelection = useRef<AbortController | undefined>(undefined);
  const [incomingExistingDraft, setIncomingExistingDraft] = useState<MobileComposerDraft>();
  const [incomingExistingDraftReady, setIncomingExistingDraftReady] = useState(false);
  const [expandedIncomingItemIds, setExpandedIncomingItemIds] = useState<ReadonlySet<string>>(() => new Set());
  const [imageOutputNotice, setImageOutputNotice] = useState("");
  const [sessionMentionsVisible, setSessionMentionsVisible] = useState(false);
  const [sessionMentionError, setSessionMentionError] = useState("");
  const [workspaceMentionsVisible, setWorkspaceMentionsVisible] = useState(false);
  const [mentionBusy, setMentionBusy] = useState(false);
  const [attachmentBusy, setAttachmentBusy] = useState(false);
  const [uploadingSubmission, setUploadingSubmission] = useState(false);
  const uploadingSubmissionRef = useRef(false);
  const uploadLeaveDecisionRef = useRef<MobileUploadLeaveDecision | undefined>(undefined);
  const [pastedImageCount, setPastedImageCount] = useState(0);
  const [photoLibraryLease, setPhotoLibraryLease] = useState<MobilePhotoLibraryLease>();
  const [imageEditorLease, setImageEditorLease] = useState<MobileComposerImageEditorLease>();
  const [composerAtomId, setComposerAtomId] = useState<string>();
  const [composerHeight, setComposerHeight] = useState(132);
  const [composerComposing, setComposerComposing] = useState(false);
  const mountedRef = useRef(true);
  const composerInputRef = useRef<MobileComposerRichInputHandle>(null);
  const profileId = state.activeProfileId;
  const profileIdRef = useRef(profileId);
  profileIdRef.current = profileId;
  const identity = profileId ? { profileId } : undefined;
  const newTaskRevision = useSyncExternalStore(listener => mobileNewTaskDrafts.subscribe(listener),
    () => identity ? mobileNewTaskDrafts.revision(identity) : 0);
  const retainedDraft = identity ? mobileNewTaskDrafts.readSync(identity) : null;
  const retained = retainedDraft?.submission;
  const queuedCreations = state.newTaskOutbox?.filter(item => item.profileId === profileId) ?? [];
  useEffect(() => {
    if (!profileId) return;
    void client.refreshQueuedNewTasks?.()?.catch(failure => {
      if (mountedRef.current && profileIdRef.current === profileId) setError(errorText(failure));
    });
  }, [profileId, state.status]);
  const localConversationOwner = useRef<{ readonly profileId: string; readonly operationId: string; readonly sessionId?: string } | undefined>(undefined);
  useEffect(() => {
    if (retained && retainedDraft?.conversation && profileId) {
      localConversationOwner.current = { profileId, operationId: retained.createOperationId,
        ...(retained.phase === "sending" ? { sessionId: retained.sessionId } : {}) };
      return;
    }
    const previous = localConversationOwner.current;
    if (!previous || previous.profileId !== profileId || state.busy) return;
    localConversationOwner.current = undefined;
    if (previous.sessionId && state.selectedId === previous.sessionId) { onCreated(); return; }
    // A definitive create failure returns all local messages to the editable form.
    if (retainedDraft && !retained) {
      const restored = editableMobileNewTaskDraft(retainedDraft);
      draftRef.current = restored; setDraft(restored);
      setComposerSelection({ start: restored.input.text.length, end: restored.input.text.length });
    }
  }, [newTaskRevision, profileId, state.busy, state.selectedId]);
  const pendingCreate = state.pending.some((item) => item.kind === "create");
  const targets = state.owner?.targets.filter((target) => target.state === TargetState.ACTIVE &&
    state.owner?.backends.some((backend) => backend.backendId === target.backendId
      && backend.capabilities?.capabilities.some((capability) => capability.name === capabilityNames.inputText && capability.support === CapabilitySupport.SUPPORTED))) ?? [];
  const targetAvailable = targets.some((target) => target.targetId === draft.targetId);
  const queueOffline = !draft.collaboration && client.canQueueOfflineNewTask?.(draft.targetId) === true;
  const nativeBrowser = targetAvailable ? client.newTaskNativeSessionBrowser?.(draft.targetId) : undefined;
  const [switchingProjectBranch, setSwitchingProjectBranch] = useState(false);
  const [modeRequest, setModeRequest] = useState<{ profileId: string; targetId: string; failed?: boolean }>();
  const projectMode = targetAvailable ? client.newTaskWorktreeMode?.(draft.targetId) : undefined;
  const restoringMode = !!modeRequest && modeRequest.profileId === profileId && modeRequest.targetId === draft.targetId
    && !retained && !draft.worktree;
  const requestProjectMode = (targetId: string) => {
    setModeRequest(profileId && client.newTaskWorktreeMode?.(targetId) ? { profileId, targetId } : undefined);
  };
  const worktreeOwnerKey = targetAvailable ? client.newTaskWorktreeOwnerKey?.(draft.targetId) : undefined;
  const onDemandBlocked = mobileCheckoutRequiresDirectory(draft.input, !!draft.taskModelGroup);
  const [readyWorktree, setReadyWorktree] = useState<MobileNewTaskEditableDraft["worktree"]>();
  const worktreeBlocked = switchingProjectBranch || restoringMode || !!draft.worktree && (
    !!draft.worktree.onDemand && onDemandBlocked || !queueOffline && (!worktreeOwnerKey || draft.worktree !== readyWorktree));
  useEffect(() => {
    if (!draftReady || !targetAvailable || draft.taskModelGroup || !client.restoreNewTaskModel) return;
    let current = true;
    const targetId = draft.targetId;
    void client.restoreNewTaskModel(targetId).then(restoredTargetId => {
      if (!current || !mountedRef.current || draftRef.current.targetId !== targetId || restoredTargetId === targetId) return;
      requestProjectMode(restoredTargetId);
      const next = { ...draftRef.current, targetId: restoredTargetId, worktree: undefined };
      draftRef.current = next; setDraft(next);
      if (identity) mobileNewTaskDrafts.save(identity, next);
    }).catch(() => undefined);
    return () => { current = false; };
  }, [draftReady, draft.targetId, draft.taskModelGroup?.groupId, profileId, targetAvailable]);
  const groupCatalog = targetAvailable ? client.taskModelGroupTransport?.(draft.targetId, true) : undefined;
  useEffect(() => {
    if (!draftReady || !groupCatalog || !draft.taskModelGroup) return;
    const request = new AbortController();
    void client.refreshNewTaskGroupMedia(draft.taskModelGroup, request.signal).catch(() => undefined);
    return () => request.abort();
  }, [draftReady, groupCatalog?.ownerKey, draft.taskModelGroup?.groupId, draft.taskModelGroup?.revision, draft.taskModelGroup?.serverId]);
  const voiceTransport = client.newTaskVoiceTransport(draft.targetId);
  const partnerCallActive = useMobilePartnerVoice()?.active === true;
  const sessionMentionControls = client.newTaskSessionMentionControls(draft.targetId);
  const workspaceMentionControls = client.newTaskWorkspaceMentionControls(draft.targetId);
  const attachmentControls = client.newTaskAttachmentControls(draft.targetId, true);
  const sessionMentionOwnerRef = useRef(sessionMentionControls?.surfaceOwnerKey);
  const workspaceMentionOwnerRef = useRef(workspaceMentionControls?.surfaceOwnerKey);
  const attachmentOwnerRef = useRef(attachmentControls?.surfaceOwnerKey);
  const attachmentGenerationRef = useRef(0);
  const attachmentNativeActivityRef = useRef(false);
  const attachmentAbortRef = useRef<AbortController | undefined>(undefined);
  const imagePasteLeaseRef = useRef<MobileNewTaskImagePasteLease | undefined>(undefined);
  const photoLibraryLeaseRef = useRef<MobilePhotoLibraryLease | undefined>(undefined);
  const imageEditorLeaseRef = useRef<MobileComposerImageEditorLease | undefined>(undefined);
  const draftRef = useRef(draft);
  const selectionRef = useRef(composerSelection);
  const referencesEditableRef = useRef(false);
  const composerTheme = useMemo(() => mobileComposerRichTheme(colors), [colors]);
  draftRef.current = draft;
  selectionRef.current = composerSelection;
  const closeImageEditor = useCallback(() => {
    const lease = imageEditorLeaseRef.current;
    if (!lease) return;
    client.cancelComposerImageEditor(lease.session.leaseId);
    imageEditorLeaseRef.current = undefined;
    setImageEditorLease(undefined);
    attachmentNativeActivityRef.current = false;
    attachmentGenerationRef.current += 1;
    attachmentOwnerRef.current = client.newTaskAttachmentControls(draftRef.current.targetId)?.surfaceOwnerKey;
    setAttachmentBusy(false);
  }, []);
  const patchDraft = (patch: Partial<typeof draft>): void => {
    const current = draftRef.current;
    if (patch.targetId !== undefined && patch.targetId !== current.targetId) requestProjectMode(patch.targetId);
    const next = { ...current, ...patch, ...(patch.targetId !== undefined && patch.targetId !== current.targetId
      ? { collaboration: undefined, worktree: undefined, taskModelGroup: undefined } : {}) };
    draftRef.current = next;
    setDraft(next);
    if (identity) mobileNewTaskDrafts.save(identity, next);
  };
  const replaceInput = (input: MobileComposerDraft, selection: MobileComposerSelection): void => {
    const next = { ...draftRef.current, input };
    draftRef.current = next;
    selectionRef.current = selection;
    setDraft(next);
    setComposerSelection(selection);
    if (identity) mobileNewTaskDrafts.save(identity, next, client.pairedNewTaskDraftReplayOwner?.(identity, next.targetId));
  };
  useEffect(() => mobileNewTaskDrafts.subscribeErrors((failedIdentity, failure) => {
    if (mountedRef.current && failedIdentity.profileId === profileId) setError(failure.message);
  }), [profileId]);
  useEffect(() => {
    mountedRef.current = true;
    setPairedHydration(undefined);
    if (!identity) {
      const input = emptyMobileComposerDraft();
      imagePasteLeaseRef.current = undefined;
      setPastedImageCount(0);
      setDraft({ targetId: "", name: "", input });
      setComposerSelection({ start: 0, end: 0 });
      setLoadedProfileId(undefined);
      setComposerAtomId(undefined);
      setDraftReady(true);
      return () => { mountedRef.current = false; };
    }
    let current = true;
    const cached = mobileNewTaskDrafts.readSync(identity);
    const cachedInput = cached?.input ?? emptyMobileComposerDraft();
    setDraft({ targetId: cached?.targetId ?? "", name: cached?.name ?? "", input: cachedInput,
      ...(cached?.taskModelGroup ? { taskModelGroup: cached.taskModelGroup } : {}),
      ...(cached?.worktree ? { worktree: cached.worktree } : {}), ...(cached?.collaboration ? { collaboration: cached.collaboration } : {}) });
    setComposerSelection({ start: cachedInput.text.length, end: cachedInput.text.length });
    setLoadedProfileId(profileId);
    setComposerAtomId(undefined);
    setDraftReady(false);
    void mobileNewTaskDrafts.read(identity).then((stored) => {
      if (!current || !mountedRef.current || state.activeProfileId !== identity.profileId) return;
      const input = stored?.input ?? emptyMobileComposerDraft();
      const next = { targetId: stored?.targetId ?? "", name: stored?.name ?? "", input,
        ...(stored?.taskModelGroup ? { taskModelGroup: stored.taskModelGroup } : {}),
        ...(stored?.worktree ? { worktree: stored.worktree } : {}), ...(stored?.collaboration ? { collaboration: stored.collaboration } : {}) };
      draftRef.current = next;
      setDraft(next);
      setComposerSelection({ start: input.text.length, end: input.text.length });
      setLoadedProfileId(identity.profileId);
      setPairedHydration(identity.profileId);
      setDraftReady(true);
    }).catch((failure) => {
      if (!current || !mountedRef.current) return;
      setDraftReady(true);
      setError(errorText(failure));
    });
    return () => {
      current = false;
      mountedRef.current = false;
      uploadLeaveDecisionRef.current?.dispose();
      uploadLeaveDecisionRef.current = undefined;
      attachmentAbortRef.current?.abort();
      attachmentNativeActivityRef.current = false;
      imagePasteLeaseRef.current = undefined;
      photoLibraryLeaseRef.current = undefined;
      if (imageEditorLeaseRef.current) {
        client.cancelComposerImageEditor(imageEditorLeaseRef.current.session.leaseId);
        imageEditorLeaseRef.current = undefined;
      }
      void mobileNewTaskDrafts.flush(identity).catch(() => undefined);
    };
  }, [profileId]);
  useEffect(() => {
    const next = sessionMentionControls?.surfaceOwnerKey;
    const changed = sessionMentionOwnerRef.current !== next;
    sessionMentionOwnerRef.current = next;
    if (changed || next === undefined) {
      setSessionMentionsVisible(false);
      setSessionMentionError("");
      setMentionBusy(false);
    }
  }, [sessionMentionControls?.surfaceOwnerKey]);
  useEffect(() => {
    const next = workspaceMentionControls?.surfaceOwnerKey;
    const changed = workspaceMentionOwnerRef.current !== next;
    workspaceMentionOwnerRef.current = next;
    if (changed || next === undefined) {
      setWorkspaceMentionsVisible(false);
      setMentionBusy(false);
    }
  }, [workspaceMentionControls?.surfaceOwnerKey]);
  useEffect(() => {
    const next = attachmentControls?.surfaceOwnerKey;
    const observed = observeMobileAttachmentAuthority(
      attachmentOwnerRef.current,
      next,
      attachmentNativeActivityRef.current
    );
    attachmentOwnerRef.current = observed.surfaceOwnerKey;
    if (observed.retired) {
      attachmentAbortRef.current?.abort();
      attachmentAbortRef.current = undefined;
      attachmentNativeActivityRef.current = false;
      imagePasteLeaseRef.current = undefined;
      setPastedImageCount(0);
      photoLibraryLeaseRef.current = undefined;
      setPhotoLibraryLease(undefined);
      if (imageEditorLeaseRef.current) {
        client.cancelComposerImageEditor(imageEditorLeaseRef.current.session.leaseId);
        imageEditorLeaseRef.current = undefined;
        setImageEditorLease(undefined);
      }
      attachmentGenerationRef.current += 1;
      setAttachmentBusy(false);
    }
  }, [attachmentControls?.surfaceOwnerKey]);
  useEffect(() => {
    const lease = imagePasteLeaseRef.current;
    if (!lease) return;
    const scopeMatches = profileId === lease.profileId && draft.targetId === lease.targetId;
    if (scopeMatches && state.status === "connected" && AppState.currentState === "active") return;
    lease.controller.abort();
    if (attachmentAbortRef.current === lease.controller) attachmentAbortRef.current = undefined;
    imagePasteLeaseRef.current = undefined;
    attachmentNativeActivityRef.current = false;
    attachmentGenerationRef.current += 1;
    setPastedImageCount(0);
    setAttachmentBusy(false);
  }, [draft.targetId, profileId, state.status]);
  useEffect(() => {
    const lease = photoLibraryLeaseRef.current;
    if (!lease) return;
    const scopeKey = profileId && draft.targetId ? `${profileId}\u001f${draft.targetId}` : "";
    if (scopeKey === lease.scopeKey && state.status !== "revoked" && state.status !== "unpaired") return;
    lease.controller.abort();
    attachmentAbortRef.current = undefined;
    attachmentNativeActivityRef.current = false;
    photoLibraryLeaseRef.current = undefined;
    setPhotoLibraryLease(undefined);
    attachmentGenerationRef.current += 1;
    setAttachmentBusy(false);
  }, [draft.targetId, profileId, state.status]);
  useEffect(() => {
    const lease = imageEditorLeaseRef.current;
    if (!lease) return;
    const scopeKey = profileId && draft.targetId ? `${profileId}\u001f${draft.targetId}` : "";
    if (lease.scopeKey === scopeKey && state.status === "connected") return;
    closeImageEditor();
  }, [closeImageEditor, draft.targetId, profileId, state.status]);
  const ownerReady = identity !== undefined && loadedProfileId === profileId && draftReady;
  // Only an explicit switch to a fresh project (or the next blank queued
  // draft) takes the local override or computer default. Hydrated drafts keep their selection.
  useEffect(() => {
    if (!restoringMode || !ownerReady || modeRequest.failed || !projectMode) return;
    const controller = new AbortController();
    const { signal } = controller;
    const { targetId, profileId: original } = modeRequest;
    const current = () => !signal.aborted && mountedRef.current && profileIdRef.current === original
      && draftRef.current.targetId === targetId && !draftRef.current.worktree
      && !mobileNewTaskDrafts.readSync({ profileId: original })?.submission;
    void (async () => {
      const proof = worktreeOwnerKey ? await client.loadNewTaskWorktree(targetId, signal) : undefined;
      if (!current()) return;
      const local = await projectMode.read(signal, proof);
      if (!current()) return;
      const { input, taskModelGroup } = draftRef.current;
      const canDefer = !!proof?.onDemandAvailable && !mobileCheckoutRequiresDirectory(input, !!taskModelGroup);
      const mode = local ?? (proof?.checkoutDefault
        ? inheritedCheckoutMode(proof.checkoutDefault, canDefer, "repository") : undefined);
      if (mode === "immediate" || mode === "on-demand") {
        const sparseProfile = resolveSparseProfile(proof?.sparseProfiles, undefined);
        const sourceRef = proof?.sourcePreference?.sourceRef;
        patchDraft({ worktree: { refreshRemote: false, ...(mode === "on-demand" && { onDemand: true }),
          ...(sourceRef && { sourceRef }), ...(sparseProfile && { sparseProfile }) } });
      }
      setModeRequest(undefined);
    })().catch(() => {
      if (current()) setModeRequest({ ...modeRequest, failed: true });
    });
    return () => controller.abort();
  }, [restoringMode, ownerReady, modeRequest, projectMode?.ownerKey, worktreeOwnerKey]);
  const favoriteOwner = ownerReady && targetAvailable ? client.newTaskModelFavoriteOwner?.(draft.targetId) : undefined;
  const groupDisclosure = useNewTaskGroupDisclosure(groupCatalog && favoriteOwner, state.owner?.generation, state.status === "connecting");
  const collaborationForm = client.newTaskCollaborationDraft?.(draft.collaboration);
  const incomingShareBatch = incomingShareState.batch;
  const existingShareDestination = incomingShareBatch?.status === "ready"
    && (incomingDestinationKind === "existing_task" || incomingShareBatch.claim?.destinationKind === "existing_task");
  const voice = useMobileVoiceInput({
    transport: voiceTransport,
    handheld: Platform.OS === "android" && voiceSurfaceActive && !existingShareDestination,
    speakerFilter: true,
    draftOwnerKey: profileId === undefined ? undefined : `new-task\u001f${profileId}`,
    enabled: voiceSurfaceActive && ownerReady && targetAvailable && state.status === "connected" && !state.busy
      && !partnerCallActive && !mentionBusy && !attachmentBusy && retained === undefined,
    readDraft: () => draftRef.current.input,
    readSelection: () => selectionRef.current,
    writeDraft: (input, selection, persist) => {
      const next = { ...draftRef.current, input };
      draftRef.current = next;
      selectionRef.current = selection;
      setDraft(next);
      setComposerSelection(selection);
      const currentProfileId = profileIdRef.current;
      if (!persist || !currentProfileId) return;
      const currentIdentity = { profileId: currentProfileId };
      mobileNewTaskDrafts.save(currentIdentity, next, client.pairedNewTaskDraftReplayOwner?.(currentIdentity, next.targetId));
      void mobileNewTaskDrafts.flush(currentIdentity).catch((failure) => {
        if (mountedRef.current && profileIdRef.current === currentProfileId) setError(errorText(failure));
      });
    },
    onError: setError,
    locale,
    isComposing: composerComposing,
    requestId: randomUUID
  });
  useMobileVoicePermissionSettings(voice.error, locale);
  const consumedTextNonceRef = useRef<string | undefined>(undefined);
  const consumedVoiceNonceRef = useRef<string | undefined>(undefined);
  const sawVoiceCheckingRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!shortcutLaunch || !ownerReady) return;
    if (consumedTextNonceRef.current !== shortcutLaunch.nonce) {
      consumedTextNonceRef.current = shortcutLaunch.nonce;
      if (shortcutLaunch.initialText) {
        const currentInput = draftRef.current.input;
        const mergedText = currentInput.text.trim()
          ? `${currentInput.text.trimEnd()}\n${shortcutLaunch.initialText}`
          : shortcutLaunch.initialText;
        replaceInput({ ...currentInput, text: mergedText }, { start: mergedText.length, end: mergedText.length });
      }
      if (!shortcutLaunch.autoStartVoice) {
        consumedVoiceNonceRef.current = shortcutLaunch.nonce;
        onShortcutLaunchConsumed?.(shortcutLaunch.nonce);
        return;
      }
    }
    if (!shortcutLaunch.autoStartVoice || consumedVoiceNonceRef.current === shortcutLaunch.nonce) return;
    if (voice.checking) {
      sawVoiceCheckingRef.current = shortcutLaunch.nonce;
      return;
    }
    if (voice.available && !voice.busy && !partnerCallActive) {
      consumedVoiceNonceRef.current = shortcutLaunch.nonce;
      void voice.start().catch(() => undefined);
      onShortcutLaunchConsumed?.(shortcutLaunch.nonce);
      return;
    }
    const voiceImpossible = !voiceTransport || !voiceSurfaceActive
      || state.status === "offline" || state.status === "revoked" || state.status === "unpaired"
      || sawVoiceCheckingRef.current === shortcutLaunch.nonce;
    if (voiceImpossible) {
      consumedVoiceNonceRef.current = shortcutLaunch.nonce;
      onShortcutLaunchConsumed?.(shortcutLaunch.nonce);
    }
  }, [onShortcutLaunchConsumed, ownerReady, partnerCallActive, shortcutLaunch, state.status, voice, voiceSurfaceActive, voiceTransport]);
  useEffect(() => {
    if (!voice.busy) return;
    setSessionMentionsVisible(false);
    setWorkspaceMentionsVisible(false);
    setSessionMentionError("");
  }, [voice.busy]);
  const referencesEditable = ownerReady && !state.busy && !mentionBusy && !attachmentBusy && !voice.busy
    && retained === undefined;
  referencesEditableRef.current = referencesEditable;
  const requestLeave = (): void => {
    const leave = (): void => { if (identity) void mobileNewTaskDrafts.flush(identity).catch(() => undefined); onBack(); };
    if (!uploadingSubmissionRef.current || !uploadLeaveDecisionRef.current) { leave(); return; }
    uploadLeaveDecisionRef.current.requestLeave(decide => Alert.alert(
      mobileMessage(locale, "newTask.leaveUploadTitle"), mobileMessage(locale, "newTask.leaveUploadBody"), [
        { text: mobileMessage(locale, "newTask.leaveUploadStay"), style: "cancel", onPress: () => decide(false) },
        { text: mobileMessage(locale, "newTask.leaveUploadDiscard"), style: "destructive", onPress: () => decide(true) }
      ], { cancelable: true, onDismiss: () => decide(false) }), leave);
  };
  const incomingBatchIdRef = useRef<string | undefined>(undefined);
  useEffect(() => () => incomingSelection.current?.abort(), [incomingShareBatch, profileId]);
  useEffect(() => {
    if (incomingBatchIdRef.current === incomingShareBatch?.batchId) return;
    incomingBatchIdRef.current = incomingShareBatch?.batchId;
    const claim = incomingShareBatch?.status === "ready" ? incomingShareBatch.claim : undefined;
    setIncomingDestinationKind(claim?.destinationKind ?? "new_task");
    setIncomingSessionId(claim?.destinationKind === "existing_task" ? claim.sessionId : undefined);
    setIncomingPartnerId(undefined);
    setIncomingGroupId(claim?.destinationKind === "partner_group" ? claim.sessionId : undefined);
    setIncomingSessionSearch("");
    setIncomingExistingDraft(undefined);
    setIncomingExistingDraftReady(false);
    setExpandedIncomingItemIds(new Set());
  }, [incomingShareBatch?.batchId]);
  useEffect(() => {
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      if (Keyboard.isVisible()) Keyboard.dismiss();
      else requestLeave();
      return true;
    });
    return () => subscription.remove();
  }, [incomingShareBatch, onBack, showIncomingShareEmpty, uploadingSubmission]);
  useEffect(() => {
    const isTaskLike = incomingDestinationKind === "existing_task" || incomingDestinationKind === "partner";
    if (isTaskLike) {
      if (!profileId || !incomingSessionId || state.selectedId !== incomingSessionId || state.status !== "connected") {
        setIncomingExistingDraft(undefined);
        setIncomingExistingDraftReady(false);
        return;
      }
      let current = true;
      const draftIdentity = { profileId, sessionId: incomingSessionId };
      setIncomingExistingDraftReady(false);
      void mobileComposerDrafts.read(draftIdentity).then((stored) => {
        if (!current || !mountedRef.current || client.state.activeProfileId !== profileId
          || client.state.selectedId !== incomingSessionId) return;
        setIncomingExistingDraft(stored ?? emptyMobileComposerDraft());
        setIncomingExistingDraftReady(true);
      }).catch((failure) => {
        if (!current || !mountedRef.current) return;
        setError(errorText(failure));
        setIncomingExistingDraftReady(false);
      });
      return () => { current = false; };
    }
    if (incomingDestinationKind === "partner_group") {
      if (!profileId || !incomingGroupId || state.status !== "connected") {
        setIncomingExistingDraft(undefined);
        setIncomingExistingDraftReady(false);
        return;
      }
      let current = true;
      let draftIdentity: { readonly profileId: string; readonly sessionId: string };
      try {
        draftIdentity = { profileId, sessionId: mobilePartnerGroupDraftSessionId(incomingGroupId) };
      } catch {
        setIncomingExistingDraft(undefined);
        setIncomingExistingDraftReady(false);
        return;
      }
      setIncomingExistingDraftReady(false);
      void mobileComposerDrafts.read(draftIdentity).then((stored) => {
        if (!current || !mountedRef.current || client.state.activeProfileId !== profileId) return;
        setIncomingExistingDraft(stored ?? emptyMobileComposerDraft());
        setIncomingExistingDraftReady(true);
      }).catch((failure) => {
        if (!current || !mountedRef.current) return;
        setError(errorText(failure));
        setIncomingExistingDraftReady(false);
      });
      return () => { current = false; };
    }
    setIncomingExistingDraft(undefined);
    setIncomingExistingDraftReady(false);
  }, [incomingDestinationKind, incomingGroupId, incomingSessionId, profileId, state.selectedId, state.status]);
  const incomingConnections = useMemo(
    () => mobileIncomingShareConnectionDestinations(state.saved, profileId),
    [state.saved, profileId]
  );
  const incomingBoundConnection = incomingShareBatch?.status === "ready" && incomingShareBatch.boundProfileId
    ? incomingConnections.find((item) => item.profileId === incomingShareBatch.boundProfileId)
    : undefined;
  const incomingGroupApi = state.status === "connected" ? client.partnerGroupApi() : undefined;
  const incomingNetworkApi = incomingShareBatch?.status === "ready" && profileId && incomingShareBatch.boundProfileId === profileId
    && state.status === "connected" ? client.partnerNetworkApi() : undefined;
  const networkSource = incomingNetworkApi?.ownerKey;
  const [incomingNetwork, setIncomingNetwork] = useState<{ owner: string; groups: NetworkShareDestination[] }>();
  useEffect(() => {
    setIncomingNetwork(undefined);
    const files = incomingNetworkApi?.attachmentPicker;
    if (!profileId || !incomingNetworkApi || !networkSource || files?.profileId !== profileId) return;
    const controller = new AbortController();
    void incomingNetworkApi.listPartnerNetwork({}, { signal: controller.signal }).then(response => {
      if (!controller.signal.aborted) setIncomingNetwork({ owner: networkSource, groups: networkShareDestinations(files.shareOwner, response.rooms) });
    }).catch(() => { /* Keep local destinations available when the network directory is offline. */ });
    return () => controller.abort();
  }, [profileId, networkSource, incomingShareBatch?.batchId]);
  const incomingSourceKey = mobileHomeSourceKey(state);
  const incomingChooserPage = useMemo(() => ({ kind: incomingDestinationKind, batch: incomingShareBatch, source: incomingSourceKey }),
    [incomingDestinationKind, incomingShareBatch, incomingSourceKey]);
  const currentChooserPage = useRef(incomingChooserPage);
  currentChooserPage.current = incomingChooserPage;
  const incomingPartners = useMemo(
    () => mobileIncomingSharePartnerDestinations(incomingPartnerShards, state.owner, profileId, incomingSourceKey),
    [incomingPartnerShards, state.owner, profileId, incomingSourceKey]
  );
  const incomingGroups = useMemo(() => {
    const local = mobileIncomingShareGroupDestinations(incomingGroupShards, profileId, incomingGroupApi?.ownerKey, incomingSourceKey);
    const network = incomingNetwork && incomingNetwork.owner === networkSource ? incomingNetwork.groups : [];
    const distinct = new Map<string, number>();
    for (const row of [...local, ...network]) distinct.set(row.groupId, (distinct.get(row.groupId) ?? 0) + 1);
    return [...local, ...network.map(row => ({ ...row, name: row.name + " · " + row.source }))]
      .filter(item => distinct.get(item.groupId) === 1);
  }, [incomingGroupShards, profileId, incomingGroupApi?.ownerKey, incomingSourceKey, incomingNetwork, networkSource]);
  const incomingPartnerSessionIds = useMemo(
    () => new Set(incomingPartners.map((partner) => partner.sessionId).filter((id): id is string => id !== undefined)),
    [incomingPartners]
  );
  const incomingAllSessions = useMemo(() => mobileIncomingShareTaskDestinations(state.owner), [state.owner]);
  const incomingSessions = useMemo(
    () => mobileIncomingShareOrderedTasks(state.owner, incomingPartnerSessionIds),
    [state.owner, incomingPartnerSessionIds]
  );
  const incomingSelectedPartner = incomingPartners.find(partner => partner.online && partner.partnerId === incomingPartnerId
    && partner.sessionId === incomingSessionId);
  const incomingSelectedSession = incomingAllSessions.find(session => session.sessionId === incomingSessionId
    && (incomingDestinationKind !== "partner" || incomingSelectedPartner?.targetId === session.targetId));
  const incomingSelectedGroup = incomingGroups.find((group) => group.groupId === incomingGroupId && group.online);
  const incomingTaskControls = (incomingDestinationKind === "existing_task" || incomingDestinationKind === "partner")
    && incomingSelectedSession && state.selectedId === incomingSelectedSession.sessionId && incomingExistingDraftReady
    ? client.taskIncomingShareControls() : undefined;
  const networkDestination = incomingSelectedGroup && "network" in incomingSelectedGroup
    ? incomingSelectedGroup as NetworkShareDestination : undefined;
  const groupOwner = () => networkDestination ? client.partnerNetworkApi()?.ownerKey : client.partnerGroupApi()?.ownerKey;
  const liveGroupControls = () => {
    if (!profileId || !incomingSelectedGroup) return;
    const expected = networkDestination ? networkSource : incomingGroupApi?.ownerKey;
    if (!expected || expected !== groupOwner()) return;
    const claimOwner = networkDestination ? incomingNetworkApi?.attachmentPicker?.shareOwner : expected;
    return claimOwner ? mobilePartnerGroupIncomingShareControls(profileId, incomingSelectedGroup.groupId, claimOwner) : undefined;
  };
  const incomingGroupControls = incomingDestinationKind === "partner_group" && incomingExistingDraftReady ? liveGroupControls() : undefined;
  const incomingControls = incomingDestinationKind === "new_task"
    ? client.newTaskIncomingShareControls(draft.targetId)
    : incomingDestinationKind === "partner_group"
      ? incomingGroupControls
      : incomingTaskControls;
  const incomingCurrentAttachments = incomingDestinationKind === "new_task"
    ? draft.input.attachments : incomingExistingDraft?.attachments;
  const incomingCurrentAtoms = incomingDestinationKind === "new_task"
    ? draft.input.atoms : incomingExistingDraft?.atoms;
  const incomingDestination = incomingDestinationKind === "new_task"
    ? { kind: "new_task" as const, targetId: draft.targetId }
    : incomingDestinationKind === "partner_group"
      ? incomingSelectedGroup
        ? { kind: "partner_group" as const, targetId: incomingSelectedGroup.groupId, groupId: incomingSelectedGroup.groupId }
        : undefined
      : incomingSelectedSession
        ? { kind: "existing_task" as const, targetId: incomingSelectedSession.targetId,
          sessionId: incomingSelectedSession.sessionId }
        : undefined;
  const incomingDestinationKey = incomingControls && incomingDestination
    ? JSON.stringify([incomingDestination, incomingControls.surfaceOwnerKey, incomingSelectedPartner?.partnerId]) : undefined;
  const incomingDestinationKeyRef = useRef(incomingDestinationKey);
  incomingDestinationKeyRef.current = incomingDestinationKey;
  const incomingSharePlan = useMemo(() => incomingShareBatch?.status === "ready"
    && incomingShareBatch.boundProfileId === profileId && incomingControls && incomingCurrentAttachments && incomingCurrentAtoms
    ? planMobileIncomingShare(incomingShareBatch, incomingCurrentAttachments, incomingControls.policy, incomingCurrentAtoms)
    : undefined, [incomingControls, incomingCurrentAttachments, incomingCurrentAtoms, incomingShareBatch, profileId]);
  const incomingShareClaimCurrent = incomingShareBatch?.status === "ready" && incomingShareBatch.claim
    && incomingSharePlan && incomingControls && incomingDestination
    ? mobileIncomingShareClaimMatches(incomingShareBatch, incomingDestination, incomingControls, incomingSharePlan)
    : undefined;
  const incomingPreview = incomingDestination && (incomingDestination.kind !== "new_task" || targetAvailable)
    ? incomingSharePlan : undefined;
  const incomingSwitchSourceEpoch = client.sessionAttentionOwnerKey();
  const incomingOwnerKey = ownerReady ? incomingShareBindingKey(state) : undefined;
  const incomingBindingKey = ownerReady && incomingShareState.supported && !incomingShareState.busy
    && incomingShareBatch?.status === "ready" && incomingShareBatch.boundProfileId === undefined && !incomingShareBatch.claim
    ? incomingOwnerKey : undefined;
  const canEditIncomingShare = incomingShareBatch?.status === "ready" && !incomingShareBatch.claim
    && !!profileId && incomingShareBatch.boundProfileId === profileId && ownerReady && state.status === "connected"
    && mobileIncomingShare.canRemoveItems;
  const incomingEditKey = canEditIncomingShare ? incomingOwnerKey : undefined;
  const incomingEditDisabled = !incomingEditKey || incomingShareState.busy || incomingSelectingTask || attachmentBusy;
  const incomingDiscardDisabled = incomingShareState.busy || incomingSelectingTask || attachmentBusy || !!incomingSwitchingProfileId;
  const incomingSearch = incomingSessionSearch.trim().toLocaleLowerCase();
  const incomingMatchingSessions = incomingSessions.filter((session) => {
    if (!incomingSearch) return true;
    const target = state.owner?.targets.find((candidate) => candidate.targetId === session.targetId);
    return `${session.displayName} ${target?.displayName ?? ""} ${session.sessionId}`
      .toLocaleLowerCase().includes(incomingSearch);
  });
  const insertSessionMention = (candidate: MobileSessionMentionCandidate): void => {
    const controls = sessionMentionControls;
    const targetId = draft.targetId;
    const ownerProfileId = profileId;
    if (!controls || sessionMentionOwnerRef.current !== controls.surfaceOwnerKey || !referencesEditable) {
      setSessionMentionsVisible(false);
      setSessionMentionError("");
      setError(mobileMessage(locale, "task.error.taskReferenceChanged"));
      return;
    }
    const ownerKey = controls.surfaceOwnerKey;
    setMentionBusy(true);
    setSessionMentionError("");
    void client.validateNewTaskSessionMentionCandidate(targetId, ownerKey, candidate).then((current) => {
      if (!mountedRef.current || profileIdRef.current !== ownerProfileId || draftRef.current.targetId !== targetId
        || sessionMentionOwnerRef.current !== ownerKey) {
        throw new Error(mobileMessage(locale, "task.error.taskReferenceChecking"));
      }
      const result = insertMobileSessionMention(draftRef.current.input, selectionRef.current, current, randomUUID());
      replaceInput(result.draft, result.selection);
      setSessionMentionsVisible(false);
      setTimeout(() => composerInputRef.current?.focus(), 0);
    }).catch((failure) => {
      if (mountedRef.current && sessionMentionOwnerRef.current === ownerKey) {
        setSessionMentionError(errorText(failure));
      }
    }).finally(() => {
      if (mountedRef.current && sessionMentionOwnerRef.current === ownerKey) setMentionBusy(false);
    });
  };
  const insertWorkspaceMention = async (
    surfaceOwnerKey: string,
    candidate: MobileWorkspaceMentionCandidate,
    lineRange?: MobileWorkspaceLineRange
  ): Promise<void> => {
    const targetId = draftRef.current.targetId;
    const ownerProfileId = profileIdRef.current;
    const controls = workspaceMentionControls;
    if (!controls || controls.surfaceOwnerKey !== surfaceOwnerKey
      || workspaceMentionOwnerRef.current !== surfaceOwnerKey || !referencesEditable) {
      setWorkspaceMentionsVisible(false);
      throw new Error(mobileMessage(locale, "task.error.workspaceReferenceChanged"));
    }
    if (lineRange !== undefined && !controls.policy.lineRanges) {
      throw new Error(mobileMessage(locale, "task.error.workspaceLineUnsupported"));
    }
    const current = await client.validateNewTaskWorkspaceMentionCandidate(
      targetId,
      surfaceOwnerKey,
      candidate
    );
    if (!mountedRef.current || profileIdRef.current !== ownerProfileId || draftRef.current.targetId !== targetId
      || workspaceMentionOwnerRef.current !== surfaceOwnerKey) {
      setWorkspaceMentionsVisible(false);
      throw new Error(mobileMessage(locale, "task.error.workspaceChecking"));
    }
    const result = insertMobileWorkspaceMention(draftRef.current.input, selectionRef.current, {
      ...current,
      ...(lineRange === undefined ? {} : { lineRange })
    }, randomUUID());
    replaceInput(result.draft, result.selection);
    setWorkspaceMentionsVisible(false);
    setTimeout(() => composerInputRef.current?.focus(), 0);
  };
  const removeMention = (mentionId: string): void => {
    try {
      const result = removeMobileComposerMention(draftRef.current.input, mentionId);
      replaceInput(result.draft, result.selection);
    } catch (failure) {
      setError(errorText(failure));
    }
  };
  const pasteClipboardText = async (request?: MobileComposerRichPasteRequest): Promise<void> => {
    const ownerProfileId = profileIdRef.current;
    const captured = request?.draft ?? draftRef.current.input;
    const selection = request?.selection ?? selectionRef.current;
    const targetId = draftRef.current.targetId;
    const ownerSnapshot = client.state.owner;
    const workspacePathControls = client.newTaskWorkspacePathPasteControls(targetId);
    if (!ownerProfileId || !referencesEditableRef.current || AppState.currentState !== "active") {
      setError(mobileMessage(locale, "task.error.returnActiveNewTaskPaste"));
      return;
    }
    setError("");
    try {
      const text = request?.text ?? await Clipboard.getStringAsync();
      if (!mountedRef.current || profileIdRef.current !== ownerProfileId
        || draftRef.current.targetId !== targetId || draftRef.current.input !== captured
        || selectionRef.current.start !== selection.start || selectionRef.current.end !== selection.end
        || !referencesEditableRef.current || client.state.activeProfileId !== ownerProfileId
        || client.state.owner !== ownerSnapshot
        || client.state.status === "unpaired" || client.state.status === "revoked"
        || AppState.currentState !== "active") {
        throw new Error(mobileMessage(locale, "task.error.newTaskClipboardChanged"));
      }
      const pathCandidates = workspacePathControls !== undefined && !isLongMobileComposerPaste(text)
        ? findMobileComposerWorkspacePathCandidates(text, workspacePathControls.serverPathDisplay)
        : [];
      let pathResolutions = [] as Awaited<ReturnType<typeof client.validateNewTaskWorkspacePathPasteCandidates>>;
      if (workspacePathControls !== undefined && pathCandidates.length > 0) {
        try {
          pathResolutions = await client.validateNewTaskWorkspacePathPasteCandidates(
            targetId,
            workspacePathControls.surfaceOwnerKey,
            pathCandidates.map((candidate) => candidate.relativePath)
          );
        } catch (failure) {
          if (client.newTaskWorkspacePathPasteControls(targetId)?.surfaceOwnerKey
            !== workspacePathControls.surfaceOwnerKey) throw failure;
          pathResolutions = [];
        }
        if (!mountedRef.current || profileIdRef.current !== ownerProfileId
          || draftRef.current.targetId !== targetId || draftRef.current.input !== captured
          || selectionRef.current.start !== selection.start || selectionRef.current.end !== selection.end
          || !referencesEditableRef.current || client.state.activeProfileId !== ownerProfileId
          || client.state.owner !== ownerSnapshot
          || client.newTaskWorkspacePathPasteControls(targetId)?.surfaceOwnerKey
            !== workspacePathControls.surfaceOwnerKey
          || client.state.status !== "connected" || AppState.currentState !== "active") {
          throw new Error(mobileMessage(locale, "task.error.newTaskWorkspaceChanged"));
        }
      }
      const result = insertMobileStructuredClipboardText(
        captured,
        selection,
        text,
        () => randomUUID(),
        workspacePathControls === undefined ? {} : {
          workspacePath: {
            workspaceId: workspacePathControls.workspaceId,
            serverPathDisplay: workspacePathControls.serverPathDisplay,
            resolutions: pathResolutions
          }
        }
      );
      replaceInput(result.draft, result.selection);
      setTimeout(() => composerInputRef.current?.focus(), 0);
      if (result.insertedAtomIds.length > 0) {
        void enrichMobileComposerRouteReferences(
          result.draft,
          result.selection,
          result.insertedAtomIds,
          (target) => client.resolveComposerRouteReference(target)
        ).then((resolved) => {
          if (mobileComposerDraftsEqual(resolved.draft, result.draft)) return;
          if (!mountedRef.current || profileIdRef.current !== ownerProfileId
            || draftRef.current.targetId !== targetId || draftRef.current.input !== result.draft
            || selectionRef.current.start !== result.selection.start
            || selectionRef.current.end !== result.selection.end
            || !referencesEditableRef.current || client.state.activeProfileId !== ownerProfileId
            || client.state.owner !== ownerSnapshot
            || client.state.status !== "connected" || AppState.currentState !== "active") return;
          replaceInput(resolved.draft, resolved.selection);
        }).catch(() => undefined);
      }
    } catch (failure) {
      if (mountedRef.current && profileIdRef.current === ownerProfileId) setError(errorText(failure));
    }
  };
  const startClipboardImagePaste = (request: MobileComposerRichImagePasteStartRequest): boolean => {
    const controls = attachmentControls;
    const ownerProfileId = profileIdRef.current;
    const current = draftRef.current;
    if (!controls || !ownerProfileId || controls.profileId !== ownerProfileId || !controls.policy.images
      || request.draft !== current.input || request.count > controls.policy.maximumItems - current.input.attachments.length
      || attachmentOwnerRef.current !== controls.surfaceOwnerKey || !referencesEditableRef.current
      || imagePasteLeaseRef.current !== undefined || attachmentNativeActivityRef.current
      || client.state.activeProfileId !== ownerProfileId || client.state.status !== "connected"
      || client.state.busy || AppState.currentState !== "active") return false;
    const generation = ++attachmentGenerationRef.current;
    const controller = new AbortController();
    const snapshot = mobileNewTaskDrafts.readSnapshot({ profileId: ownerProfileId });
    void snapshot.catch(() => undefined);
    const lease: MobileNewTaskImagePasteLease = {
      count: request.count,
      controller,
      controls,
      draft: current,
      generation,
      profileId: ownerProfileId,
      snapshot,
      targetId: current.targetId
    };
    imagePasteLeaseRef.current = lease;
    attachmentAbortRef.current = controller;
    attachmentNativeActivityRef.current = true;
    setSessionMentionsVisible(false);
    setWorkspaceMentionsVisible(false);
    setAttachmentBusy(true);
    setPastedImageCount(request.count);
    setError("");
    return true;
  };
  const cancelClipboardImagePaste = (sourceDraft: MobileComposerDraft): void => {
    const lease = imagePasteLeaseRef.current;
    if (!lease || lease.draft.input !== sourceDraft) return;
    lease.controller.abort();
    imagePasteLeaseRef.current = undefined;
    if (attachmentAbortRef.current === lease.controller) attachmentAbortRef.current = undefined;
    attachmentNativeActivityRef.current = false;
    attachmentGenerationRef.current += 1;
    setPastedImageCount(0);
    setAttachmentBusy(false);
  };
  const pasteClipboardImages = async (request: MobileComposerRichImagePasteRequest): Promise<void> => {
    const lease = imagePasteLeaseRef.current;
    if (!lease || request.draft !== lease.draft.input || request.count !== request.images.length
      || request.count !== lease.count) {
      if (lease) cancelClipboardImagePaste(lease.draft.input);
      setError(mobileMessage(locale, "task.error.clipboardBatchNewTask"));
      return;
    }
    try {
      const result = await commitMobileComposerImagePaste({
        buildDraft: (input) => ({ ...lease.draft, input }),
        files: mobileAttachmentFiles,
        flush: () => mobileNewTaskDrafts.flush({ profileId: lease.profileId }),
        imagePaste: mobileComposerImagePaste,
        input: lease.draft.input,
        newId: randomUUID,
        payloads: request.images,
        policy: lease.controls.policy,
        profileId: lease.profileId,
        readBackMatches: (committed) => {
          const retainedDraft = mobileNewTaskDrafts.readSync({ profileId: lease.profileId });
          return retainedDraft !== null && retainedDraft.submission === undefined
            && sameMobileNewTaskEditableDraft(retainedDraft, committed);
        },
        saveIfRevision: (next, revision) => mobileNewTaskDrafts.saveIfRevision(
          { profileId: lease.profileId },
          next,
          revision,
          client.pairedNewTaskDraftReplayOwner?.({ profileId: lease.profileId }, lease.targetId)
        ),
        signal: lease.controller.signal,
        snapshot: lease.snapshot,
        snapshotMatches: (stored) => stored !== undefined && stored.submission === undefined
          && sameMobileNewTaskEditableDraft(stored, lease.draft),
        validateAuthority: () => {
          const latest = client.newTaskAttachmentControls(lease.targetId);
          if (!mountedRef.current || imagePasteLeaseRef.current !== lease
            || attachmentGenerationRef.current !== lease.generation
            || attachmentAbortRef.current !== lease.controller || lease.controller.signal.aborted
            || profileIdRef.current !== lease.profileId || draftRef.current !== lease.draft
            || client.state.activeProfileId !== lease.profileId || client.state.status !== "connected"
            || client.state.busy || AppState.currentState !== "active"
            || attachmentOwnerRef.current !== lease.controls.surfaceOwnerKey
            || !sameMobileAttachmentControls(latest, lease.controls)) {
            throw new Error(mobileMessage(locale, "task.error.clipboardAttachmentChanged"));
          }
        }
      });
      if (!mountedRef.current || imagePasteLeaseRef.current !== lease
        || attachmentGenerationRef.current !== lease.generation || profileIdRef.current !== lease.profileId) return;
      draftRef.current = result.draft;
      setDraft(result.draft);
      setComposerSelection(selectionRef.current);
    } catch (failure) {
      if (mountedRef.current && profileIdRef.current === lease.profileId) {
        const retainedDraft = mobileNewTaskDrafts.readSync({ profileId: lease.profileId });
        if (retainedDraft !== null && retainedDraft.submission === undefined) {
          const recovered = editableMobileNewTaskDraft(retainedDraft);
          const selection = boundedComposerSelection(selectionRef.current, recovered.input.text.length);
          draftRef.current = recovered;
          selectionRef.current = selection;
          setDraft(recovered);
          setComposerSelection(selection);
        }
        if (attachmentGenerationRef.current === lease.generation) setError(errorText(failure));
      }
    } finally {
      if (imagePasteLeaseRef.current === lease) imagePasteLeaseRef.current = undefined;
      if (attachmentAbortRef.current === lease.controller) attachmentAbortRef.current = undefined;
      if (mountedRef.current && attachmentGenerationRef.current === lease.generation) {
        attachmentNativeActivityRef.current = false;
        setPastedImageCount(0);
        setAttachmentBusy(false);
      }
    }
  };
  const removeComposerAtom = (atomId: string): void => {
    try {
      const result = removeMobileComposerAtom(draftRef.current.input, atomId);
      replaceInput(result.draft, result.selection);
      setComposerAtomId(undefined);
    } catch (failure) {
      setError(errorText(failure));
    }
  };
  const savePastedTextAtom = (atomId: string, text: string): void => {
    try {
      const result = updateMobilePastedTextAtom(draftRef.current.input, atomId, text);
      replaceInput(result.draft, result.selection);
      setComposerAtomId(undefined);
    } catch (failure) {
      setError(errorText(failure));
    }
  };
  const addAttachments = async (source: "picker" | "camera" | "photos"): Promise<void> => {
    const controls = attachmentControls;
    const ownerProfileId = profileIdRef.current;
    const targetId = draftRef.current.targetId;
    if (!controls || !ownerProfileId || controls.profileId !== ownerProfileId
      || attachmentOwnerRef.current !== controls.surfaceOwnerKey || !referencesEditable
      || attachmentNativeActivityRef.current) {
      const sourceName = mobileMessage(locale, source === "camera" ? "attachments.source.camera"
        : source === "photos" ? "attachments.source.photos" : "attachments.source.filePicker");
      setError(mobileMessage(locale, "task.error.attachmentReopenNewTask", { source: sourceName }));
      return;
    }
    const generation = ++attachmentGenerationRef.current;
    const controller = new AbortController();
    attachmentAbortRef.current = controller;
    attachmentNativeActivityRef.current = true;
    setSessionMentionsVisible(false);
    setWorkspaceMentionsVisible(false);
    setAttachmentBusy(true);
    setError("");
    let staged: readonly MobileComposerAttachment[] = [];
    try {
      staged = source === "camera"
        ? await mobileAttachmentCamera.captureAndStage(
            ownerProfileId,
            draftRef.current.input.attachments,
            controls.policy,
            randomUUID,
            controller.signal
          )
        : source === "photos"
          ? await mobilePhotoLibrary.pickSystemAndStage(
              ownerProfileId,
              draftRef.current.input.attachments,
              controls.policy,
              randomUUID,
              controller.signal
            )
          : await mobileAttachmentFiles.pickAndStage(
            ownerProfileId,
            draftRef.current.input.attachments,
            controls.policy,
            randomUUID,
            controller.signal
          );
      if (staged.length === 0) return;
      const latest = await waitForMobileAttachmentAuthority(
        { profileId: ownerProfileId, surfaceOwnerKey: controls.surfaceOwnerKey },
        () => client.newTaskAttachmentControls(targetId, true),
        (listener) => client.subscribe(() => listener()),
        {
          signal: controller.signal,
          retired: () => {
            const current = client.state;
            return profileIdRef.current !== ownerProfileId || draftRef.current.targetId !== targetId
              || current.activeProfileId !== ownerProfileId
              || current.status === "revoked" || current.status === "unpaired"
              || AppState.currentState === "active" && (current.status === "connected" || current.status === "offline")
                && client.newTaskAttachmentControls(targetId, true) === undefined;
          }
        }
      );
      if (!mountedRef.current || attachmentGenerationRef.current !== generation
        || profileIdRef.current !== ownerProfileId || draftRef.current.targetId !== targetId
        || latest.profileId !== ownerProfileId || latest.surfaceOwnerKey !== controls.surfaceOwnerKey
        || attachmentOwnerRef.current !== controls.surfaceOwnerKey) {
        throw new Error(mobileMessage(locale, "task.error.selectedMediaChanged"));
      }
      const input = {
        ...draftRef.current.input,
        attachments: appendMobileComposerAttachments(
          draftRef.current.input.attachments,
          staged,
          latest.policy
        )
      };
      replaceInput(input, selectionRef.current);
      staged = [];
      await mobileNewTaskDrafts.flush(identity);
    } catch (failure) {
      await Promise.all(staged.map((attachment) => mobileAttachmentFiles.remove(ownerProfileId, attachment)
        .catch(() => undefined)));
      if (mountedRef.current && attachmentGenerationRef.current === generation) setError(errorText(failure));
    } finally {
      if (attachmentAbortRef.current === controller) {
        attachmentAbortRef.current = undefined;
        attachmentNativeActivityRef.current = false;
        if (mountedRef.current && attachmentGenerationRef.current === generation) setAttachmentBusy(false);
      }
    }
  };
  const sameIncomingSource = () => mountedRef.current && AppState.currentState === "active"
    && client.state.activeProfileId === profileId && mobileHomeSourceKey(client.state) === incomingSourceKey
    && client.sessionAttentionOwnerKey() === incomingSwitchSourceEpoch;
  const switchIncomingConnection = async (targetProfileId: string): Promise<void> => {
    const candidate = incomingConnections.find((item) => item.profileId === targetProfileId);
    const rendered = state.saved.find((item) => item.profileId === targetProfileId);
    const currentMatches = client.state.saved.filter((item) => item.profileId === targetProfileId);
    const current = currentMatches.length === 1 ? currentMatches[0] : undefined;
    const sameSource = () => sameIncomingSource() && mobileIncomingShare.snapshot === incomingShareState;
    if (!sameSource() || incomingSwitchInFlight.current || incomingSelection.current || attachmentNativeActivityRef.current
      || incomingShareState.busy || !candidate?.eligible || !rendered || current?.credentialState !== "available"
      || mobilePartnerRosterSourceKey(rendered) !== mobilePartnerRosterSourceKey(current)) return;
    incomingSwitchInFlight.current = true;
    setIncomingSwitchingProfileId(targetProfileId);
    setError("");
    setIncomingShareNotice("");
    try {
      await client.connectSaved(targetProfileId);
    } catch {
      if (sameSource()) setError(mobileMessage(locale, "incoming.actionFailed"));
    } finally {
      incomingSwitchInFlight.current = false;
      if (mountedRef.current) setIncomingSwitchingProfileId(undefined);
    }
  };
  const switchIncomingDestination = (kind: typeof incomingDestinationKind) => {
    if (currentChooserPage.current !== incomingChooserPage || kind === incomingDestinationKind
      || !sameIncomingSource() || mobileIncomingShare.snapshot !== incomingShareState
      || incomingShareState.busy || attachmentNativeActivityRef.current) return;
    incomingSelection.current?.abort();
    incomingSelection.current = undefined;
    setIncomingSelectingTask(false);
    setIncomingDestinationKind(kind);
    setIncomingSessionId(incomingShareBatch?.status === "ready" && incomingShareBatch.claim?.destinationKind === "existing_task"
      ? incomingShareBatch.claim.sessionId : undefined);
    setIncomingPartnerId(undefined);
    setIncomingGroupId(undefined);
    setError("");
  };
  const currentIncomingTask = (sessionId: string, targetId: string, partnerId?: string) => {
    const current = client.state;
    if (mobileHomeSourceKey(current) !== incomingSourceKey) return false;
    if (partnerId !== undefined) return mobileIncomingSharePartnerDestinations(partnerRoster.snapshot, current.owner, profileId, incomingSourceKey)
      .some(partner => partner.online && partner.partnerId === partnerId && partner.sessionId === sessionId && partner.targetId === targetId);
    return mobileIncomingShareTaskDestinations(current.owner).some(session => session.sessionId === sessionId && session.targetId === targetId);
  };
  const chooseIncomingExistingTask = async (sessionId: string, partnerId?: string): Promise<void> => {
    const batch = incomingShareBatch;
    const matching = incomingAllSessions.find((session) => session.sessionId === sessionId);
    if (currentChooserPage.current !== incomingChooserPage || !mountedRef.current || !batch || batch.status !== "ready" || batch.boundProfileId !== profileId
      || !matching || !incomingOwnerKey || incomingShareBindingKey(client.state) !== incomingOwnerKey
      || !currentIncomingTask(sessionId, matching.targetId, partnerId)
      || mobileIncomingShare.snapshot !== incomingShareState || incomingShareState.busy || AppState.currentState !== "active"
      || incomingSelection.current || incomingSwitchInFlight.current || attachmentNativeActivityRef.current
      || batch.claim && (batch.claim.destinationKind !== "existing_task" || batch.claim.sessionId !== sessionId)) return;
    const selection = new AbortController();
    const sourceKey = mobileHomeSourceKey(state);
    const current = () => !selection.signal.aborted && mountedRef.current && AppState.currentState === "active"
      && mobileIncomingShare.snapshot.batch === batch && client.state.activeProfileId === profileId
      && mobileHomeSourceKey(client.state) === sourceKey && incomingShareBindingKey(client.state) !== undefined;
    incomingSelection.current = selection;
    setIncomingSelectingTask(true);
    setError("");
    try {
      await client.select(sessionId, selection.signal);
      if (!current()) return;
      if (client.state.selectedId !== sessionId || !currentIncomingTask(sessionId, matching.targetId, partnerId)) {
        throw new Error(mobileMessage(locale, "incoming.authorityChanged"));
      }
      setIncomingGroupId(undefined);
      setIncomingSessionId(sessionId);
      setIncomingPartnerId(partnerId);
      setIncomingDestinationKind(partnerId === undefined ? "existing_task" : "partner");
    } catch {
      if (current()) setError(mobileMessage(locale, "incoming.actionFailed"));
    } finally {
      if (incomingSelection.current === selection) {
        incomingSelection.current = undefined;
        if (mountedRef.current) setIncomingSelectingTask(false);
      }
    }
  };
  const chooseIncomingGroup = (groupId: string): void => {
    const batch = incomingShareBatch;
    const candidate = incomingGroups.find((item) => item.groupId === groupId && item.online);
    if (currentChooserPage.current !== incomingChooserPage || !mountedRef.current || !batch || batch.status !== "ready" || batch.boundProfileId !== profileId
      || !candidate || ("network" in candidate ? !networkSource || client.partnerNetworkApi()?.ownerKey !== networkSource
        : !incomingGroupApi || client.partnerGroupApi()?.ownerKey !== incomingGroupApi.ownerKey)
      || !incomingOwnerKey || incomingShareBindingKey(client.state) !== incomingOwnerKey
      || mobileIncomingShare.snapshot !== incomingShareState || incomingShareState.busy || AppState.currentState !== "active"
      || incomingSelection.current || incomingSwitchInFlight.current || attachmentNativeActivityRef.current
      || batch.claim && (batch.claim.destinationKind !== "partner_group" || batch.claim.sessionId !== groupId)) return;
    setError("");
    setIncomingSessionId(undefined);
    setIncomingPartnerId(undefined);
    setIncomingGroupId(groupId);
    setIncomingDestinationKind("partner_group");
  };
  const bindIncomingShare = async (batch: MobileIncomingShareReadyBatch): Promise<void> => {
    if (!mountedRef.current) return;
    if (!profileId || !incomingBindingKey || profileIdRef.current !== profileId || AppState.currentState !== "active"
      || mobileIncomingShare.snapshot !== incomingShareState || batch !== incomingShareBatch
      || incomingShareBindingKey(client.state) !== incomingBindingKey) {
      setError(mobileMessage(locale, "incoming.authorityChanged"));
      return;
    }
    setError("");
    setIncomingShareNotice("");
    try {
      await mobileIncomingShare.bind(batch.batchId, profileId);
    } catch {
      if (mountedRef.current && mobileIncomingShare.snapshot.batch === batch && incomingShareBindingKey(client.state) === incomingBindingKey) {
        setError(mobileMessage(locale, "incoming.actionFailed"));
      }
    }
  };
  const discardIncomingShare = async (): Promise<void> => {
    // Binding, claiming and removing an item can all change the same batch ID's contents.
    if (currentChooserPage.current !== incomingChooserPage || !incomingShareBatch || incomingDiscardDisabled
      || !sameIncomingSource() || mobileIncomingShare.snapshot !== incomingShareState
      || incomingSelection.current || incomingSwitchInFlight.current || attachmentNativeActivityRef.current) return;
    setError("");
    setIncomingShareNotice("");
    try {
      await mobileIncomingShare.discard(incomingShareBatch.batchId);
      if (!sameIncomingSource()) return;
      const remainder = mobileIncomingShare.snapshot;
      if (remainder.busy || remainder.error || remainder.batch) return;
      if (showIncomingShareEmpty) requestLeave();
      else setIncomingShareNotice(mobileMessage(locale, "incoming.discarded"));
    } catch {
      if (sameIncomingSource() && mobileIncomingShare.snapshot.batch === incomingShareBatch) {
        setError(mobileMessage(locale, "incoming.actionFailed"));
      }
    }
  };
  const removeIncomingItem = async (batch: MobileIncomingShareReadyBatch, itemId: string): Promise<void> => {
    const sameOwner = () => mountedRef.current && AppState.currentState === "active"
      && profileIdRef.current === profileId && incomingShareBindingKey(client.state) === incomingEditKey;
    if (incomingEditDisabled || !profileId || batch.boundProfileId !== profileId || !sameOwner()
      || mobileIncomingShare.snapshot !== incomingShareState || incomingShareState.batch !== batch
      || attachmentNativeActivityRef.current) return;
    setError("");
    setIncomingShareNotice("");
    try {
      await mobileIncomingShare.removeItem(batch.batchId, profileId, itemId);
      if (!sameOwner()) return;
      const remainder = mobileIncomingShare.snapshot;
      if (!remainder.busy && !remainder.batch && !remainder.error && showIncomingShareEmpty) requestLeave();
    } catch {
      if (sameOwner() && mobileIncomingShare.snapshot.batch?.batchId === batch.batchId) {
        setError(mobileMessage(locale, "incoming.actionFailed"));
      }
    }
  };
  const importIncomingShare = async (batch: MobileIncomingShareReadyBatch): Promise<void> => {
    const controls = incomingControls;
    const destination = incomingDestination;
    const ownerProfileId = profileIdRef.current;
    const destinationReady = destination?.kind === "new_task"
      ? destination.targetId === draftRef.current.targetId && referencesEditable
        && client.newTaskIncomingShareControls(destination.targetId)?.surfaceOwnerKey === controls?.surfaceOwnerKey
      : destination?.kind === "partner_group"
        ? incomingExistingDraftReady && incomingSelectedGroup?.groupId === destination.groupId
          && liveGroupControls()?.surfaceOwnerKey === controls?.surfaceOwnerKey
        : destination?.kind === "existing_task"
          && incomingExistingDraftReady && state.selectedId === destination.sessionId
          && currentIncomingTask(destination.sessionId, destination.targetId, incomingPartnerId)
          && client.taskIncomingShareControls()?.surfaceOwnerKey === controls?.surfaceOwnerKey;
    if (currentChooserPage.current !== incomingChooserPage || !controls || !destination || !destinationReady
      || !ownerProfileId || mobileIncomingShare.snapshot.batch !== batch
      || controls.profileId !== ownerProfileId || batch.boundProfileId !== ownerProfileId
      || !incomingOwnerKey || incomingShareBindingKey(client.state) !== incomingOwnerKey
      || incomingDestinationKeyRef.current !== incomingDestinationKey
      || attachmentNativeActivityRef.current || incomingSelection.current || incomingSwitchInFlight.current
      || AppState.currentState !== "active") {
      setError(mobileMessage(locale, "incoming.authorityChanged"));
      return;
    }
    const generation = ++attachmentGenerationRef.current;
    const controller = new AbortController();
    attachmentAbortRef.current = controller;
    attachmentNativeActivityRef.current = true;
    setSessionMentionsVisible(false);
    setWorkspaceMentionsVisible(false);
    setAttachmentBusy(true);
    setError("");
    setIncomingShareNotice("");
    const verifyGroup = async (): Promise<void> => {
      if (destination.kind !== "partner_group") return;
      if (networkDestination) {
        const network = client.partnerNetworkApi();
        if (!network || network.ownerKey !== networkSource || !await verifyNetworkShare(network, networkDestination, ownerProfileId, controller.signal)) {
          throw new Error(mobileMessage(locale, "incoming.authorityAdding"));
        }
        return;
      }
      const api = client.partnerGroupApi();
      if (!api || api.ownerKey !== incomingGroupApi?.ownerKey) throw new Error(mobileMessage(locale, "incoming.authorityAdding"));
      const response = await api.get(destination.groupId, undefined, controller.signal);
      const group = response.detail?.group;
      if (!group || group.id !== destination.groupId || group.deleting) {
        throw new Error(mobileMessage(locale, "incoming.authorityAdding"));
      }
    };
    try {
      const currentAttachments = destination.kind === "new_task"
        ? draftRef.current.input.attachments : incomingExistingDraft?.attachments;
      const currentAtoms = destination.kind === "new_task"
        ? draftRef.current.input.atoms : incomingExistingDraft?.atoms;
      if (!currentAttachments || !currentAtoms) throw new Error(mobileMessage(locale, "incoming.authorityChanged"));
      const preview = planMobileIncomingShare(batch, currentAttachments, controls.policy, currentAtoms);
      if (!incomingPreview || preview.accepted.length !== incomingPreview.accepted.length
        || preview.accepted.some((item, index) => incomingPreview.accepted[index]?.storageId !== item.storageId)) {
        throw new Error(mobileMessage(locale, "incoming.authorityChanged"));
      }
      if (destination.kind === "partner_group") await verifyGroup();
      if (controller.signal.aborted || mobileIncomingShare.snapshot.batch !== batch
        || incomingDestinationKeyRef.current !== incomingDestinationKey
        || incomingShareBindingKey(client.state) !== incomingOwnerKey || AppState.currentState !== "active") {
        throw new Error(mobileMessage(locale, "incoming.authorityChanged"));
      }
      const claimedBatch = await mobileIncomingShare.claim(
        batch.batchId,
        ownerProfileId,
        destination,
        controls,
        preview
      );
      const claimId = claimedBatch.claim?.claimId;
      if (!claimId) throw new Error(mobileMessage(locale, "incoming.claimUnavailable"));
      const result = await commitMobileIncomingShare({
        batch: claimedBatch,
        profileId: ownerProfileId,
        destination,
        controls,
        newTaskDraftStore: mobileNewTaskDrafts,
        composerDraftStore: mobileComposerDrafts,
        attachmentFiles: mobileAttachmentFiles,
        signal: controller.signal,
        allowFreshClaim: batch.claim === undefined,
        validateAuthority: async () => {
          const latest = await waitForMobileAttachmentAuthority(
            { profileId: ownerProfileId, surfaceOwnerKey: controls.surfaceOwnerKey },
            () => destination.kind === "new_task"
              ? client.newTaskIncomingShareControls(destination.targetId)
              : destination.kind === "partner_group"
                ? liveGroupControls()
                : client.state.selectedId === destination.sessionId
                  ? client.taskIncomingShareControls() : undefined,
            (listener) => client.subscribe(() => listener()),
            {
              signal: controller.signal,
              retired: () => {
                const current = client.state;
                if (profileIdRef.current !== ownerProfileId || current.activeProfileId !== ownerProfileId
                  || current.status === "revoked" || current.status === "unpaired"
                  || AppState.currentState !== "active") return true;
                if (destination.kind === "new_task") {
                  return draftRef.current.targetId !== destination.targetId
                    || current.status === "connected"
                      && client.newTaskIncomingShareControls(destination.targetId) === undefined;
                }
                if (destination.kind === "partner_group") {
                  return current.status === "connected" && !liveGroupControls();
                }
                const sessions = current.owner?.sessions.filter((session) => session.sessionId === destination.sessionId);
                return current.selectedId !== destination.sessionId || sessions?.length !== 1
                  || sessions[0]?.targetId !== destination.targetId
                  || current.status === "connected" && client.taskIncomingShareControls() === undefined;
              }
            }
          );
          if (destination.kind === "partner_group") await verifyGroup();
          if (!mountedRef.current || attachmentGenerationRef.current !== generation
            || incomingDestinationKeyRef.current !== incomingDestinationKey || AppState.currentState !== "active"
            || profileIdRef.current !== ownerProfileId
            || destination.kind === "new_task" && (draftRef.current.targetId !== destination.targetId
              || client.newTaskIncomingShareControls(destination.targetId)?.surfaceOwnerKey !== controls.surfaceOwnerKey)
            || destination.kind === "partner_group" && liveGroupControls()?.surfaceOwnerKey !== controls.surfaceOwnerKey
            || destination.kind === "existing_task" && (client.state.selectedId !== destination.sessionId
              || !currentIncomingTask(destination.sessionId, destination.targetId, incomingPartnerId)
              || client.taskIncomingShareControls()?.surfaceOwnerKey !== controls.surfaceOwnerKey)) {
            throw new Error(mobileMessage(locale, "incoming.authorityAdding"));
          }
          return latest;
        },
        acknowledge: () => mobileIncomingShare.acknowledge(batch.batchId, ownerProfileId, claimId)
      });
      if (!mountedRef.current || profileIdRef.current !== ownerProfileId
        || attachmentGenerationRef.current !== generation) return;
      const currentControls = destination.kind === "new_task"
        ? client.newTaskIncomingShareControls(destination.targetId)
        : destination.kind === "partner_group"
          ? liveGroupControls()
          : client.state.selectedId === destination.sessionId ? client.taskIncomingShareControls() : undefined;
      if (client.state.activeProfileId !== ownerProfileId || client.state.status !== "connected"
        || !sameMobileAttachmentControls(currentControls, controls)
        || destination.kind === "new_task" && draftRef.current.targetId !== destination.targetId) {
        setIncomingShareNotice(mobileMessage(locale,
          result.plan.accepted.length > 0 ? "incoming.importedElsewhere" : "incoming.noneAdded"));
        return;
      }
      if (result.destinationKind === "new_task") {
        draftRef.current = result.draft;
        setDraft(result.draft);
      } else if (result.destinationKind === "partner_group") {
        setIncomingExistingDraft(result.draft);
        onImportedPartnerGroup?.(result.groupId, !!networkDestination);
      } else {
        setIncomingExistingDraft(result.draft);
        onImportedExistingTask();
      }
      setIncomingShareNotice([
        result.plan.accepted.length > 0
          ? mobileMessage(locale, "incoming.result", {
            verb: mobileMessage(locale, result.replayed ? "incoming.confirmed" : "incoming.added"),
            count: result.plan.accepted.length
          })
          : mobileMessage(locale, "incoming.noneAdded"),
        result.plan.rejected.length > 0
          ? mobileMessage(locale, "incoming.skipped", {
            count: result.plan.rejected.length,
            items: mobileMessage(locale, result.plan.rejected.length === 1 ? "incoming.itemWas" : "incoming.itemsWere")
          })
          : ""
      ].filter(Boolean).join(" "));
    } catch (reason) {
      if (destination.kind === "new_task") {
        const retainedDraft = mobileNewTaskDrafts.readSync({ profileId: ownerProfileId });
        if (mountedRef.current && profileIdRef.current === ownerProfileId && attachmentGenerationRef.current === generation && retainedDraft
          && retainedDraft.submission === undefined) {
          const next = editableMobileNewTaskDraft(retainedDraft);
          draftRef.current = next;
          setDraft(next);
        }
      } else if (mountedRef.current && profileIdRef.current === ownerProfileId && attachmentGenerationRef.current === generation) {
        setIncomingExistingDraft(mobileComposerDrafts.readSync({ profileId: ownerProfileId,
          sessionId: destination.kind === "partner_group" ? mobilePartnerGroupDraftSessionId(destination.groupId) : destination.sessionId }) ?? emptyMobileComposerDraft());
      }
      if (mountedRef.current && attachmentGenerationRef.current === generation) {
        const authority = mobileMessage(locale, "incoming.authorityAdding");
        setError([reason instanceof Error && reason.message === authority ? authority : "", mobileMessage(locale, "incoming.actionFailed")].filter(Boolean).join(" "));
      }
    } finally {
      if (attachmentAbortRef.current === controller) {
        attachmentAbortRef.current = undefined;
        attachmentNativeActivityRef.current = false;
        if (mountedRef.current && attachmentGenerationRef.current === generation) setAttachmentBusy(false);
      }
    }
  };
  const openPhotoLibrary = (): void => {
    if (!canBrowseMobilePhotoLibraryDirectly(Platform.OS)) {
      void addAttachments("photos");
      return;
    }
    const controls = attachmentControls;
    const ownerProfileId = profileIdRef.current;
    const targetId = draftRef.current.targetId;
    if (!controls || !ownerProfileId || controls.profileId !== ownerProfileId
      || attachmentOwnerRef.current !== controls.surfaceOwnerKey || !referencesEditable
      || attachmentNativeActivityRef.current || !mobilePhotoLibrarySupported(controls.policy)) {
      setError(mobileMessage(locale, "task.error.photoLibraryNewTask"));
      return;
    }
    const generation = ++attachmentGenerationRef.current;
    const controller = new AbortController();
    const lease: MobilePhotoLibraryLease = {
      controls,
      scopeKey: `${ownerProfileId}\u001f${targetId}`,
      generation,
      controller
    };
    attachmentAbortRef.current = controller;
    attachmentNativeActivityRef.current = true;
    photoLibraryLeaseRef.current = lease;
    setSessionMentionsVisible(false);
    setWorkspaceMentionsVisible(false);
    setAttachmentBusy(true);
    setError("");
    setPhotoLibraryLease(lease);
  };
  const closePhotoLibrary = (): void => {
    const lease = photoLibraryLeaseRef.current;
    if (!lease) return;
    lease.controller.abort();
    if (attachmentAbortRef.current === lease.controller) attachmentAbortRef.current = undefined;
    attachmentNativeActivityRef.current = false;
    photoLibraryLeaseRef.current = undefined;
    setPhotoLibraryLease(undefined);
    attachmentGenerationRef.current += 1;
    attachmentOwnerRef.current = client.newTaskAttachmentControls(draftRef.current.targetId)?.surfaceOwnerKey;
    setAttachmentBusy(false);
  };
  const addPhotoLibraryAssets = async (assets: readonly MobilePhotoLibraryAsset[]): Promise<void> => {
    const lease = photoLibraryLeaseRef.current;
    const ownerProfileId = profileIdRef.current;
    const targetId = draftRef.current.targetId;
    if (!lease || !ownerProfileId || lease.controls.profileId !== ownerProfileId
      || lease.scopeKey !== `${ownerProfileId}\u001f${targetId}`
      || attachmentGenerationRef.current !== lease.generation) {
      throw new Error(mobileMessage(locale, "task.error.photoLibraryNewTask"));
    }
    let staged: readonly MobileComposerAttachment[] = [];
    try {
      staged = await mobilePhotoLibrary.stageSelectedAssets(
        ownerProfileId,
        draftRef.current.input.attachments,
        lease.controls.policy,
        assets,
        randomUUID,
        lease.controller.signal
      );
      const latest = await waitForMobileAttachmentAuthority(
        { profileId: ownerProfileId, surfaceOwnerKey: lease.controls.surfaceOwnerKey },
        () => client.newTaskAttachmentControls(targetId),
        (listener) => client.subscribe(() => listener()),
        {
          signal: lease.controller.signal,
          retired: () => {
            const current = client.state;
            return profileIdRef.current !== ownerProfileId || draftRef.current.targetId !== targetId
              || current.activeProfileId !== ownerProfileId
              || current.status === "revoked" || current.status === "unpaired"
              || AppState.currentState === "active" && current.status === "connected"
                && client.newTaskAttachmentControls(targetId) === undefined;
          }
        }
      );
      if (!mountedRef.current || photoLibraryLeaseRef.current !== lease
        || attachmentGenerationRef.current !== lease.generation
        || profileIdRef.current !== ownerProfileId || draftRef.current.targetId !== targetId
        || latest.profileId !== ownerProfileId
        || latest.surfaceOwnerKey !== lease.controls.surfaceOwnerKey
        || attachmentOwnerRef.current !== lease.controls.surfaceOwnerKey) {
        throw new Error(mobileMessage(locale, "task.error.selectedPhotosChanged"));
      }
      const input = {
        ...draftRef.current.input,
        attachments: appendMobileComposerAttachments(
          draftRef.current.input.attachments,
          staged,
          latest.policy
        )
      };
      replaceInput(input, selectionRef.current);
      staged = [];
      await mobileNewTaskDrafts.flush({ profileId: ownerProfileId });
    } catch (failure) {
      await Promise.all(staged.map((attachment) => mobileAttachmentFiles.remove(ownerProfileId, attachment)
        .catch(() => undefined)));
      throw failure instanceof Error ? failure : new Error(errorText(failure));
    }
  };
  const removeAttachment = async (attachmentId: string): Promise<void> => {
    const ownerProfileId = profileIdRef.current;
    if (!identity || !ownerProfileId || !referencesEditable) return;
    const generation = ++attachmentGenerationRef.current;
    setAttachmentBusy(true);
    try {
      const result = removeMobileComposerAttachment(draftRef.current.input.attachments, attachmentId);
      replaceInput({ ...draftRef.current.input, attachments: result.attachments }, selectionRef.current);
      await mobileNewTaskDrafts.flush(identity);
      const retainedDraft = mobileNewTaskDrafts.readSync(identity);
      if (retainedDraft?.input.attachments.some((attachment) => attachment.attachmentId === attachmentId)) {
        throw new Error(mobileMessage(locale, "task.error.attachmentRemovalNewTask"));
      }
      await mobileAttachmentFiles.remove(ownerProfileId, result.removed);
    } catch (failure) {
      if (mountedRef.current && attachmentGenerationRef.current === generation) setError(errorText(failure));
    } finally {
      if (mountedRef.current && attachmentGenerationRef.current === generation) setAttachmentBusy(false);
    }
  };
  const openImageEditor = async (attachmentId: string): Promise<void> => {
    const ownerProfileId = profileIdRef.current;
    const targetId = draftRef.current.targetId;
    const attachment = draftRef.current.input.attachments.find((candidate) => candidate.attachmentId === attachmentId);
    if (!ownerProfileId || !targetId || attachment?.kind !== "image" || !referencesEditable
      || attachmentNativeActivityRef.current || imageEditorLeaseRef.current) return;
    const generation = ++attachmentGenerationRef.current;
    const controller = new AbortController();
    attachmentAbortRef.current = controller;
    attachmentNativeActivityRef.current = true;
    setSessionMentionsVisible(false);
    setWorkspaceMentionsVisible(false);
    setAttachmentBusy(true);
    setError("");
    let opened = false;
    try {
      const session = await client.openComposerImageEditor({
        surface: "new-task",
        targetId,
        attachmentId
      }, controller.signal);
      const scopeKey = `${ownerProfileId}\u001f${targetId}`;
      if (!mountedRef.current || attachmentGenerationRef.current !== generation
        || profileIdRef.current !== ownerProfileId || draftRef.current.targetId !== targetId) {
        client.cancelComposerImageEditor(session.leaseId);
        return;
      }
      const lease = { session, scopeKey };
      attachmentNativeActivityRef.current = false;
      imageEditorLeaseRef.current = lease;
      setImageEditorLease(lease);
      opened = true;
    } catch (failure) {
      if (!controller.signal.aborted && mountedRef.current && attachmentGenerationRef.current === generation) {
        setError(errorText(failure));
      }
    } finally {
      if (attachmentAbortRef.current === controller) attachmentAbortRef.current = undefined;
      if (!opened && mountedRef.current && attachmentGenerationRef.current === generation) {
        attachmentNativeActivityRef.current = false;
        setAttachmentBusy(false);
      }
    }
  };
  const saveImageEditor = async (
    strokes: readonly MobileImageAnnotationStroke[],
    burned: MobileBurnedImage | undefined,
    signal: AbortSignal
  ): Promise<void> => {
    const lease = imageEditorLeaseRef.current;
    if (!lease) throw new Error(mobileMessage(locale, "task.error.imageEditorClosed"));
    const result = await client.commitComposerImageEditor(lease.session.leaseId, strokes, burned, signal);
    if (!mountedRef.current || imageEditorLeaseRef.current !== lease || result.surface !== "new-task"
      || lease.scopeKey !== `${profileIdRef.current ?? ""}\u001f${draftRef.current.targetId}`) {
      throw new Error(mobileMessage(locale, "task.error.imageEditorNewTask"));
    }
    const next = { ...draftRef.current, input: result.draft };
    draftRef.current = next;
    setDraft(next);
  };
  const [pairedNotice, setPairedNotice] = useState<DraftNotice>();
  const pairedLabels = draftLabels(locale);
  const pairedKey = client.newComposerOwnerKey?.();
  const pairedReady = !!profileId && ownerReady && pairedHydration === profileId && !!pairedKey && voiceSurfaceActive
    && !state.busy && !retained && !retainedDraft?.conversation && !pendingCreate && !draft.collaboration
    && !newCollaborationVisible && !newObjectiveVisible && !incomingShareBatch && !showIncomingShareEmpty
    && !shortcutLaunch && !consumedTextNonceRef.current && !voice.busy && !attachmentBusy && !mentionBusy
    && !composerComposing && !composerAtomId && !imageEditorLease && !photoLibraryLease && !uploadingSubmission;
  useLayoutEffect(() => {
    setPairedNotice(undefined);
    if (!pairedReady || !profileId || !pairedKey) return;
    const identity = { profileId }, authority = attachmentControls?.surfaceOwnerKey;
    const current = () => mountedRef.current && AppState.currentState === "active" && profileIdRef.current === profileId
      && client.newComposerOwnerKey() === pairedKey && !client.state.busy && !uploadLeaveDecisionRef.current
      && !uploadingSubmissionRef.current && !attachmentNativeActivityRef.current && !imageEditorLeaseRef.current
      && !photoLibraryLeaseRef.current && attachmentOwnerRef.current === authority && draftRef.current === draft
      && mobileNewTaskDrafts.revision(identity) === newTaskRevision;
    const local = async () => {
      await mobileNewTaskDrafts.flush(identity);
      const snap = await mobileNewTaskDrafts.readSnapshot(identity);
      if (!current() || snap.revision !== newTaskRevision || snap.draft?.submission
        || !mobileComposerDraftsEqual(snap.draft?.input ?? emptyMobileComposerDraft(), draft.input)) {
        throw new Error("The new-task editor changed.");
      }
      return snap;
    };
    return followPairedDraft({
      current, notify: setPairedNotice, digest: bytes => pairedHex(pairedSha256(bytes)),
      open: async signal => {
        await waitForMobileDraftInstall(identity);
        if (!signal.aborted && current()) return client.openNewComposerDraft(pairedKey, signal);
      },
      encode: async signal => { await local(); return encodeMobileDraft(draft.input, profileId, mobileAttachmentFiles, signal); },
      install: async (body, signal, acknowledge) => {
        const snap = await local();
        const staged = await decodeMobileDraft(body, profileId, mobileAttachmentFiles,
          client.newTaskAttachmentControls(draft.targetId)?.policy, randomUUID, signal);
        const next = { ...draft, input: staged.draft };
        let adopted = false;
        try {
          adopted = !signal.aborted && current() && mobileNewTaskDrafts.saveIfRevision(identity, next, snap.revision);
          if (!adopted) return false;
        } finally { if (!adopted) await staged.discard(); }
        draftRef.current = next;
        const end = staged.draft.text.length;
        selectionRef.current = { start: end, end };
        setComposerSelection(selectionRef.current);
        setDraft(next);
        return finishMobileDraftInstall(identity, mobileNewTaskDrafts.flush(identity), acknowledge,
          mobileAttachmentFiles, draft.input.attachments, () => mobileNewTaskDrafts.readSync(identity));
      }
    });
  }, [pairedReady, pairedKey, profileId, draft, newTaskRevision, attachmentControls?.surfaceOwnerKey]);

  const submit = (): void => {
    if (!identity || voice.busy || worktreeBlocked) return;
    const submission = draftRef.current;
    if (submission.collaboration && !collaborationForm) { setError(mobileMessage(locale, "newTask.returnActive")); return; }
    const clearPaired = pairedReady && pairedKey ? prepareNewComposerClear(async signal => {
      await waitForMobileDraftInstall(identity);
      return client.openNewComposerDraft(pairedKey, signal);
    },
      signal => encodeMobileDraft(submission.input, identity.profileId, mobileAttachmentFiles, signal), bytes => pairedHex(pairedSha256(bytes))) : undefined;
    const decision = new MobileUploadLeaveDecision();
    uploadLeaveDecisionRef.current?.dispose(); uploadLeaveDecisionRef.current = decision;
    setError("");
    mobileNewTaskDrafts.save(identity, submission);
    void mobileNewTaskDrafts.flush(identity).then(() => client.create(submission.targetId, submission.name, submission.input, undefined, collaborationForm, {
      optimisticConversation: true,
      signal: decision.controller.signal, waitForLeaveDecision: () => decision.waitForLeaveDecision(),
      onUploadingChange: uploading => { if (mountedRef.current && uploadLeaveDecisionRef.current === decision) {
        uploadingSubmissionRef.current = uploading; setUploadingSubmission(uploading);
      } }
    }, submission.worktree, ...(submission.taskModelGroup ? [submission.taskModelGroup] as const : []))).then((result) => {
      if (result.definitive && result.sent) void clearPaired?.().catch(() => undefined);
      if (result.queued && mountedRef.current && client.state.activeProfileId === identity.profileId
        && draftRef.current === submission) {
        requestProjectMode(submission.targetId);
        const next = { targetId: submission.targetId, name: "", input: emptyMobileComposerDraft() };
        draftRef.current = next;
        const selection = { start: 0, end: 0 };
        selectionRef.current = selection;
        setDraft(next);
        setComposerSelection(selection);
      }
      if (result.sessionId && result.definitive && !mobileNewTaskDrafts.readSync(identity)?.submission && mountedRef.current
        && client.state.activeProfileId === identity.profileId && client.state.selectedId === result.sessionId) onCreated();
    }).catch((failure) => { if (mountedRef.current && !decision.controller.signal.aborted) setError(errorText(failure)); })
      .finally(() => { if (uploadLeaveDecisionRef.current === decision) uploadLeaveDecisionRef.current = undefined; });
  };
  const projectCreation = useMobileProjectCreation(client, state.owner, { colors, locale }, targetId => {
    const owner = client.state.owner;
    const created = owner?.targets.find(target => target.targetId === targetId && target.state === TargetState.ACTIVE);
    if (!mountedRef.current || profileIdRef.current !== profileId || !ownerReady || retained || attachmentBusy || voice.busy
      || !created || !owner?.backends.some(backend => backend.backendId === created.backendId && backend.capabilities?.capabilities
        .some(capability => capability.name === capabilityNames.inputText && capability.support === CapabilitySupport.SUPPORTED))) return;
    setSessionMentionsVisible(false);
    setWorkspaceMentionsVisible(false);
    setSessionMentionError("");
    patchDraft({ targetId });
  });
  if (identity && retained && retainedDraft?.conversation) return <MobilePendingNewTaskConversation
    key={`${identity.profileId}:${retained.createOperationId}`} client={client} store={mobileNewTaskDrafts} identity={identity}
    draft={retainedDraft} colors={colors} locale={locale} onBack={requestLeave} error={error || state.error} />;
  // Keep the 20-point content inset while leaving the wallpaper visible at the edges.
  return <ScrollView testID="newTask.form" keyboardShouldPersistTaps="handled"
    style={colors.canvas ? { backgroundColor: colors.surface, marginHorizontal: 12 } : undefined}
    contentContainerStyle={colors.canvas ? [styles.screen, { paddingHorizontal: 8 }] : styles.screen}>
    {projectCreation.sheet}
    <Back label={mobileMessage(locale, "common.tasks")}
      accessibilityLabel={mobileMessage(locale, "common.backTo", { label: mobileMessage(locale, "common.tasks") })}
      onPress={requestLeave} colors={colors} />
    <Text style={[styles.title, { color: colors.ink }]}>{mobileMessage(locale,
      incomingShareBatch?.status === "ready" && incomingDestinationKind !== "new_task"
        ? "incoming.title" : "newTask.title")}</Text>
    {!(incomingShareBatch?.status === "ready" && incomingDestinationKind !== "new_task") &&
      <Text style={[styles.description, { color: colors.muted }]}>{mobileMessage(locale, "newTask.description")}</Text>}
    {voiceSurfaceActive && ownerReady && !incomingShareBatch && !showIncomingShareEmpty && !partnerCallActive && <MobilePluginUiNotice
      scope="new" getTransport={() => client.extensionCatalogTransport()} colors={colors} locale={locale}
      state={state} disabled={state.busy || voice.busy || attachmentBusy} />}
    {queuedCreations.length > 0 && <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}
      accessibilityLabel={mobileMessage(locale, "newTask.outbox")}>
      <Text style={[styles.label, { color: colors.ink }]}>{mobileMessage(locale, "newTask.outbox")}</Text>
      {queuedCreations.map(item => <View key={item.operationId} style={styles.field}>
        <Text style={[styles.label, { color: colors.ink }]}>{item.name}</Text>
        <Text style={[styles.caption, { color: colors.muted }]}>{item.error || mobileMessage(locale,
          item.state === "queued" ? "newTask.outboxWaiting" : item.state === "confirming" ? "newTask.outboxConfirming" : "newTask.outboxReview")}</Text>
        {item.cancellable && <Action label={mobileMessage(locale, "newTask.outboxCancel")} compact colors={colors}
          disabled={state.busy || item.state === "confirming" && state.status !== "connected"}
          onPress={() => void client.cancelQueuedNewTask(item.operationId).catch(failure => setError(errorText(failure)))} />}
        {item.state === "confirming" && <Action label={mobileMessage(locale, "newTask.checkRetained")} compact colors={colors}
          disabled={state.busy || state.status !== "connected"} onPress={() => void client.reconcile().catch(failure => setError(errorText(failure)))} />}
        {item.state === "needs-review" && <Action label={mobileMessage(locale, "newTask.outboxRestore")} compact colors={colors}
              disabled={state.busy || !!retained || draft.name.trim() !== "" || draft.input.text.trim() !== "" || draft.input.attachments.length > 0}
              onPress={() => void client.restoreQueuedNewTask(item.operationId).then(restored => {
                if (!mountedRef.current || profileIdRef.current !== item.profileId) return;
                const next = editableMobileNewTaskDraft(restored), end = next.input.text.length;
                draftRef.current = next;
                selectionRef.current = { start: end, end };
                setDraft(next);
                setComposerSelection(selectionRef.current);
              }).catch(failure => setError(errorText(failure)))} />}
      </View>)}
    </View>}
    {incomingShareNotice && <Banner text={incomingShareNotice} colors={colors} />}
    {incomingShareState.error && !incomingShareBatch && <View style={styles.field}>
      <Banner text={mobileMessage(locale, "incoming.inboxError")} colors={colors} />
      <Action label={mobileMessage(locale, "incoming.retry")} colors={colors} compact
        disabled={incomingShareState.busy} onPress={() => void mobileIncomingShare.refresh().catch(() => undefined)} />
    </View>}
    {showIncomingShareEmpty && !incomingShareBatch && !incomingShareState.busy && !incomingShareState.error &&
      <View style={styles.field}>
        <Banner text={mobileMessage(locale, "incoming.empty")} colors={colors} />
        <Action label={mobileMessage(locale, "incoming.retry")} colors={colors} compact
          onPress={() => void mobileIncomingShare.refresh().catch(() => undefined)} />
      </View>}
    {incomingShareBatch && <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}
      accessibilityRole="summary" accessibilityLabel={mobileMessage(locale, "incoming.summary")}>
      <Text style={[styles.label, { color: colors.ink }]}>{mobileMessage(locale, "incoming.title")}</Text>
      {incomingShareBatch.status === "invalid" ? <>
        <Text accessibilityRole="alert" style={[styles.warning, { color: colors.negative, paddingHorizontal: 0 }]}>
          {mobileMessage(locale, "incoming.invalidBatch")}
        </Text>
        <Action label={mobileMessage(locale, incomingShareState.busy ? "incoming.discarding" : "incoming.discardInvalid")} colors={colors} compact
          disabled={incomingDiscardDisabled} onPress={() => void discardIncomingShare()} />
      </> : <>
        <Text style={[styles.description, { color: colors.muted }]}>
          {mobileMessage(locale, "incoming.waiting", {
            count: incomingShareBatch.items.length + incomingShareBatch.overflowCount,
            items: mobileMessage(locale, incomingShareBatch.items.length + incomingShareBatch.overflowCount === 1
              ? "incoming.item" : "incoming.items")
          })}
        </Text>
        {incomingShareBatch.boundProfileId === undefined ? <>
          <Text style={[styles.caption, { color: colors.muted }]}>{mobileMessage(locale, "incoming.chooseConnection")}</Text>
          <View style={styles.actionRow}>
            <Action key={JSON.stringify([incomingShareBatch.batchId, incomingBindingKey])}
              label={mobileMessage(locale, incomingShareState.busy ? "incoming.binding" : "incoming.useConnection")} colors={colors} compact
              disabled={!incomingBindingKey || !!incomingSwitchingProfileId}
              onPress={() => void bindIncomingShare(incomingShareBatch)} />
            <Action label={mobileMessage(locale, "common.discard")} colors={colors} compact disabled={incomingDiscardDisabled}
              onPress={() => void discardIncomingShare()} />
          </View>
          {incomingConnections.some((item) => !item.active) && <>
            <Text style={[styles.caption, { color: colors.muted }]}>{mobileMessage(locale, "incoming.otherConnections")}</Text>
            {incomingConnections.filter((item) => !item.active).map((item) => (
              <Pressable key={item.profileId} accessibilityRole="button"
                accessibilityLabel={item.displayName}
                accessibilityState={{ disabled: !item.eligible || incomingShareState.busy || !!incomingSwitchingProfileId }}
                disabled={!item.eligible || incomingShareState.busy || !!incomingSwitchingProfileId}
                onPress={() => void switchIncomingConnection(item.profileId)}
                style={[styles.choice, { minHeight: 44, paddingVertical: 6, borderBottomWidth: 1, borderColor: colors.border, opacity: item.eligible ? 1 : 0.5 }]}>
                <Text style={[styles.body, { color: colors.ink, flex: 1 }]}>
                  {incomingSwitchingProfileId === item.profileId
                    ? mobileMessage(locale, "incoming.switchingConnection")
                    : mobileMessage(locale, "incoming.switchConnection", { name: item.displayName })}
                </Text>
                {!item.eligible && <Text style={[styles.caption, { color: colors.negative }]}>
                  {mobileMessage(locale, "incoming.connectionUnavailable")}
                </Text>}
              </Pressable>
            ))}
          </>}
        </> : incomingShareBatch.boundProfileId !== profileId ? <>
          <Text accessibilityRole="alert" style={[styles.warning, { color: colors.negative, paddingHorizontal: 0 }]}>
            {mobileMessage(locale, "incoming.boundMismatch")}
          </Text>
          <View style={styles.actionRow}>
            {incomingBoundConnection?.eligible && <Action
              label={incomingSwitchingProfileId === incomingBoundConnection.profileId
                ? mobileMessage(locale, "incoming.switchingConnection")
                : mobileMessage(locale, "incoming.switchConnection", { name: incomingBoundConnection.displayName })}
              colors={colors} compact
              disabled={incomingShareState.busy || !!incomingSwitchingProfileId}
              onPress={() => void switchIncomingConnection(incomingBoundConnection.profileId)} />}
            <Action label={mobileMessage(locale, incomingShareState.busy ? "incoming.discarding" : "incoming.discardBound")} colors={colors} compact
              disabled={incomingDiscardDisabled} onPress={() => void discardIncomingShare()} />
          </View>
        </> : <>
          <Text style={[styles.section, { color: colors.muted }]}>{mobileMessage(locale, "incoming.destination")}</Text>
          <View style={[styles.modeTabs, { borderColor: colors.border, backgroundColor: colors.background }]} accessibilityRole="radiogroup">
            <Pressable accessibilityRole="radio" accessibilityState={{ selected: incomingDestinationKind === "new_task",
              disabled: incomingShareState.busy || attachmentBusy || (incomingShareBatch.claim !== undefined && incomingShareBatch.claim.destinationKind !== "new_task") }}
              disabled={incomingShareState.busy || attachmentBusy || (incomingShareBatch.claim !== undefined && incomingShareBatch.claim.destinationKind !== "new_task")}
              style={[styles.modeTab, { minHeight: 44, backgroundColor: incomingDestinationKind === "new_task" ? colors.surface : "transparent" }]}
              onPress={() => switchIncomingDestination("new_task")}>
              <Text style={[styles.modeTabText, { color: colors.ink }]}>{mobileMessage(locale, "incoming.newTaskDraft")}</Text>
            </Pressable>
            <Pressable accessibilityRole="radio" accessibilityState={{ selected: incomingDestinationKind === "existing_task",
              disabled: incomingShareState.busy || attachmentBusy || (incomingShareBatch.claim !== undefined && incomingShareBatch.claim.destinationKind !== "existing_task") }}
              disabled={incomingShareState.busy || attachmentBusy || (incomingShareBatch.claim !== undefined && incomingShareBatch.claim.destinationKind !== "existing_task")}
              style={[styles.modeTab, { minHeight: 44, backgroundColor: incomingDestinationKind === "existing_task" ? colors.surface : "transparent" }]}
              onPress={() => switchIncomingDestination("existing_task")}>
              <Text style={[styles.modeTabText, { color: colors.ink }]}>{mobileMessage(locale, "incoming.existingTaskDraft")}</Text>
            </Pressable>
            {incomingPartners.length > 0 && <Pressable accessibilityRole="radio" accessibilityState={{ selected: incomingDestinationKind === "partner",
              disabled: incomingShareState.busy || attachmentBusy || (incomingShareBatch.claim !== undefined && incomingShareBatch.claim.destinationKind !== "existing_task") }}
              disabled={incomingShareState.busy || attachmentBusy || (incomingShareBatch.claim !== undefined && incomingShareBatch.claim.destinationKind !== "existing_task")}
              style={[styles.modeTab, { minHeight: 44, backgroundColor: incomingDestinationKind === "partner" ? colors.surface : "transparent" }]}
              onPress={() => switchIncomingDestination("partner")}>
              <Text style={[styles.modeTabText, { color: colors.ink }]}>{mobileMessage(locale, "incoming.partnerDraft")}</Text>
            </Pressable>}
            {incomingGroups.length > 0 && <Pressable accessibilityRole="radio" accessibilityState={{ selected: incomingDestinationKind === "partner_group",
              disabled: incomingShareState.busy || attachmentBusy || (incomingShareBatch.claim !== undefined && incomingShareBatch.claim.destinationKind !== "partner_group") }}
              disabled={incomingShareState.busy || attachmentBusy || (incomingShareBatch.claim !== undefined && incomingShareBatch.claim.destinationKind !== "partner_group")}
              style={[styles.modeTab, { minHeight: 44, backgroundColor: incomingDestinationKind === "partner_group" ? colors.surface : "transparent" }]}
              onPress={() => switchIncomingDestination("partner_group")}>
              <Text style={[styles.modeTabText, { color: colors.ink }]}>{mobileMessage(locale, "incoming.groupDraft")}</Text>
            </Pressable>}
          </View>
          {incomingDestinationKind === "partner" && <>
            <Text style={[styles.caption, { color: colors.muted }]}>{mobileMessage(locale, "incoming.choosePartner")}</Text>
            {incomingSelectedSession && <Text accessibilityRole="summary" style={[styles.body, { color: colors.ink }]}>
              {mobileMessage(locale, "incoming.taskSelected", {
                name: incomingSelectedPartner?.displayName
                  || incomingSelectedSession.displayName || mobileMessage(locale, "home.untitledTask")
              })}
            </Text>}
            {incomingPartners.map((partner) => {
              const selectable = partner.online && partner.sessionId !== undefined
                && (!incomingShareBatch.claim || incomingShareBatch.claim.sessionId === partner.sessionId);
              return <Pressable key={partner.partnerId} accessibilityRole="radio"
                accessibilityLabel={partner.displayName}
                accessibilityState={{ selected: incomingSelectedPartner === partner,
                  disabled: !selectable || incomingSelectingTask || attachmentBusy || incomingShareState.busy }}
                disabled={!selectable || incomingSelectingTask || attachmentBusy || incomingShareState.busy}
                onPress={() => { if (partner.sessionId) void chooseIncomingExistingTask(partner.sessionId, partner.partnerId); }}
                style={[styles.choice, { minHeight: 48, paddingVertical: 8, borderBottomWidth: 1, borderColor: colors.border, opacity: selectable ? 1 : 0.5 }]}>
                <Text style={[styles.body, { color: colors.ink, flex: 1 }]}>
                  {partner.displayName}{!partner.online ? ` · ${mobileMessage(locale, "incoming.destinationOffline")}` : ""}
                </Text>
                {incomingSelectedPartner === partner && <Text style={[styles.body, { color: colors.accent }]}>✓</Text>}
              </Pressable>;
            })}
            {incomingPartners.length === 0 && <Text style={[styles.caption, { color: colors.muted }]}>
              {mobileMessage(locale, "incoming.noPartner")}</Text>}
          </>}
          {incomingDestinationKind === "partner_group" && <>
            <Text style={[styles.caption, { color: colors.muted }]}>{mobileMessage(locale, "incoming.chooseGroup")}</Text>
            {incomingSelectedGroup && <Text accessibilityRole="summary" style={[styles.body, { color: colors.ink }]}>
              {mobileMessage(locale, "incoming.groupSelected", { name: incomingSelectedGroup.name })}
            </Text>}
            {incomingGroups.map((group) => {
              const selectable = group.online && (!incomingShareBatch.claim || incomingShareBatch.claim.sessionId === group.groupId);
              return <Pressable key={group.groupId} accessibilityRole="radio"
                accessibilityLabel={group.name}
                accessibilityState={{ selected: incomingGroupId === group.groupId,
                  disabled: !selectable || attachmentBusy || incomingShareState.busy }}
                disabled={!selectable || attachmentBusy || incomingShareState.busy}
                onPress={() => chooseIncomingGroup(group.groupId)}
                style={[styles.choice, { minHeight: 48, paddingVertical: 8, borderBottomWidth: 1, borderColor: colors.border, opacity: selectable ? 1 : 0.5 }]}>
                <Text style={[styles.body, { color: colors.ink, flex: 1 }]}>
                  {group.name} · {group.memberCount}{!group.online ? ` · ${mobileMessage(locale, "incoming.destinationOffline")}` : ""}
                </Text>
                {incomingGroupId === group.groupId && <Text style={[styles.body, { color: colors.accent }]}>✓</Text>}
              </Pressable>;
            })}
            {incomingGroups.length === 0 && <Text style={[styles.caption, { color: colors.muted }]}>
              {mobileMessage(locale, "incoming.noGroup")}</Text>}
          </>}
          {incomingDestinationKind === "existing_task" && <>
            <Text style={[styles.caption, { color: colors.muted }]}>{mobileMessage(locale, "incoming.chooseTask")}</Text>
            {incomingSelectedSession && <Text accessibilityRole="summary" style={[styles.body, { color: colors.ink }]}>
              {mobileMessage(locale, "incoming.taskSelected", {
                name: incomingSelectedSession.displayName || mobileMessage(locale, "home.untitledTask")
              })}
            </Text>}
            {!incomingShareBatch.claim && <TextInput value={incomingSessionSearch} onChangeText={setIncomingSessionSearch}
              placeholder={mobileMessage(locale, "incoming.searchTask")} placeholderTextColor={colors.muted}
              accessibilityLabel={mobileMessage(locale, "incoming.searchTask")}
              style={[styles.input, { color: colors.ink, borderColor: colors.border, backgroundColor: colors.surface }]}
              autoCorrect={false} returnKeyType="search" />}
            {(incomingShareBatch.claim ? incomingAllSessions.filter((session) => session.sessionId === incomingShareBatch.claim?.sessionId)
              : incomingMatchingSessions.slice(0, 20)).map((session) => {
              const target = state.owner?.targets.find((candidate) => candidate.targetId === session.targetId);
              const label = `${session.displayName || mobileMessage(locale, "home.untitledTask")} · ${target?.displayName ?? ""} · ${session.sessionId.slice(0, 8)}`;
              return <Pressable key={session.sessionId} accessibilityRole="radio"
                accessibilityLabel={label} accessibilityState={{ selected: incomingSessionId === session.sessionId,
                  disabled: incomingSelectingTask || attachmentBusy || incomingShareState.busy }}
                disabled={incomingSelectingTask || attachmentBusy || incomingShareState.busy}
                onPress={() => void chooseIncomingExistingTask(session.sessionId)}
                style={[styles.choice, { minHeight: 48, paddingVertical: 8, borderBottomWidth: 1, borderColor: colors.border }]}>
                <Text style={[styles.body, { color: colors.ink, flex: 1 }]}>{label}</Text>
                {incomingSessionId === session.sessionId && <Text style={[styles.body, { color: colors.accent }]}>✓</Text>}
              </Pressable>;
            })}
            {incomingMatchingSessions.length === 0 && <Text style={[styles.caption, { color: colors.muted }]}>
              {mobileMessage(locale, "incoming.noTask")}</Text>}
            {!incomingShareBatch.claim && incomingMatchingSessions.length > 20 && <Text style={[styles.caption, { color: colors.muted }]}>
              {mobileMessage(locale, "incoming.moreTasks")}</Text>}
            {(incomingSelectingTask || incomingSessionId && !incomingExistingDraftReady) &&
              <Text style={[styles.caption, { color: colors.muted }]}>{mobileMessage(locale, "incoming.taskLoading")}</Text>}
          </>}
          {incomingShareClaimCurrent === false ? <>
            <Text accessibilityRole="alert" style={[styles.warning, { color: colors.negative, paddingHorizontal: 0 }]}>
              {mobileMessage(locale, "incoming.claimedMismatch")}
            </Text>
            <Action label={mobileMessage(locale, "incoming.discardClaimed")} colors={colors} compact
              disabled={incomingDiscardDisabled}
              onPress={() => void discardIncomingShare()} />
          </> : <>
            <Text style={[styles.caption, { color: colors.muted }]}>{incomingPreview
              ? mobileMessage(locale, "incoming.preview", { accepted: incomingPreview.accepted.length, skipped: incomingPreview.rejected.length })
              : mobileMessage(locale, "incoming.chooseCompatible")}</Text>
            {incomingShareBatch.items.map(item => {
              const skipped = item.state === "rejected" || incomingPreview?.rejected.some(rejection => rejection.itemId === item.itemId);
              if (!incomingPreview && !canEditIncomingShare && !skipped) return null;
              return <View key={item.itemId} style={{ paddingVertical: 6 }}>
                <View style={styles.actionRow}>
                  <Text style={[styles.caption, { flex: 1, color: colors.ink, fontWeight: "600" }]}>
                    {mobileMessage(locale, "incoming.itemNumber", { index: item.ordinal + 1 })}
                    {item.state === "rejected" ? (item.fileName ? ` · ${item.fileName}` : "") : " · " + (item.kind === "file"
                      ? mobileMessage(locale, "incoming.previewFile", { name: item.fileName, size: formatMobileAttachmentBytes(item.byteSize) })
                      : mobileMessage(locale, item.kind === "url" ? "incoming.previewUrl" : "incoming.previewText"))}
                  </Text>
                  {canEditIncomingShare && <Pressable key={JSON.stringify([incomingShareBatch.batchId, incomingEditKey])} accessibilityRole="button"
                    accessibilityLabel={mobileMessage(locale, "incoming.removeItem", { index: item.ordinal + 1 })}
                    disabled={incomingEditDisabled} accessibilityState={{ disabled: incomingEditDisabled }}
                    style={{ minWidth: 44, minHeight: 44, justifyContent: "center" }}
                    onPress={() => void removeIncomingItem(incomingShareBatch, item.itemId)}>
                    <Text style={[styles.caption, { color: colors.negative }]}>{mobileMessage(locale, "common.remove")}</Text>
                  </Pressable>}
                </View>
                {skipped ? <Text accessibilityRole="alert" style={[styles.caption, { color: colors.negative }]}>
                  {mobileMessage(locale, "incoming.rejectedItem")}
                </Text> : item.state === "ready" && item.kind !== "file" && <>
                  <Text selectable style={[styles.body, { color: colors.ink }]}>
                    {expandedIncomingItemIds.has(item.itemId) ? item.text : item.text.slice(0, 300)}
                  </Text>
                  {item.text.length > 300 && <Action compact colors={colors}
                    label={mobileMessage(locale, expandedIncomingItemIds.has(item.itemId)
                      ? "incoming.previewLess" : "incoming.previewMore")}
                    onPress={() => setExpandedIncomingItemIds((current) => {
                      const next = new Set(current);
                      if (next.has(item.itemId)) next.delete(item.itemId); else next.add(item.itemId);
                      return next;
                    })} />}
                </>}
              </View>;
            })}
            {incomingShareBatch.overflowCount > 0 && <Text accessibilityRole="alert"
              style={[styles.caption, { color: colors.negative }]}>{mobileMessage(locale, "incoming.overflow", {
                count: incomingShareBatch.overflowCount,
                items: mobileMessage(locale, incomingShareBatch.overflowCount === 1 ? "incoming.itemWas" : "incoming.itemsWere")
              })}</Text>}
            <View style={styles.actionRow}>
              {incomingPreview && incomingDestination && <Action label={mobileMessage(locale, attachmentBusy || incomingShareState.busy ? "incoming.adding"
                : incomingPreview.accepted.length > 0
                  ? (incomingDestination.kind === "partner_group" ? "incoming.addToGroup" : "incoming.add")
                  : "incoming.confirmClear")}
                colors={colors} compact disabled={incomingShareState.busy || incomingSelectingTask || attachmentBusy
                  || incomingDestination.kind === "new_task" && !referencesEditable
                  || incomingDestination.kind !== "new_task" && (!incomingExistingDraftReady || state.busy)}
                onPress={() => void importIncomingShare(incomingShareBatch)} />}
              <Action label={mobileMessage(locale, "common.discard")} colors={colors} compact disabled={incomingDiscardDisabled}
                onPress={() => void discardIncomingShare()} />
            </View>
          </>}
        </>}
        {incomingShareState.error && <Text accessibilityRole="alert"
          style={[styles.warning, { color: colors.negative, paddingHorizontal: 0 }]}>
          {mobileMessage(locale, "incoming.actionFailed")}</Text>}
      </>}
    </View>}
    {!(incomingShareBatch?.status === "ready" && incomingDestinationKind !== "new_task") && <>
    <Text style={[styles.section, { color: colors.muted }]}>{mobileMessage(locale, "newTask.project")}</Text>
    {projectCreation.open && <Action label={mobileMessage(locale, "newTask.createProject")} onPress={projectCreation.open}
      colors={colors} disabled={!ownerReady || state.busy || attachmentBusy || voice.busy || retained !== undefined || pendingCreate} />}
    {targets.length === 0 && <Text style={[styles.description, { color: colors.muted }]}>
      {mobileMessage(locale, projectCreation.open ? "newTask.noTextProject" : "newTask.noProject")}</Text>}
    {targets.map((target) => <Pressable key={target.targetId} accessibilityRole="radio" accessibilityState={{ selected: draft.targetId === target.targetId }}
      accessibilityLabel={mobileMessage(locale, "newTask.projectAccessibility", { name: target.displayName })} disabled={!ownerReady || state.busy || attachmentBusy || voice.busy || retained !== undefined}
      onPress={() => {
        setSessionMentionsVisible(false);
        setWorkspaceMentionsVisible(false);
        setSessionMentionError("");
        patchDraft({ targetId: target.targetId });
      }}
      style={[styles.row, !ownerReady || state.busy || attachmentBusy || voice.busy || retained !== undefined ? styles.disabled : undefined,
        { backgroundColor: colors.surface, borderColor: draft.targetId === target.targetId ? colors.accent : colors.border }]}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <NewTaskProjectIcon targetId={target.targetId} colors={colors} />
        <Text style={[styles.label, { color: colors.ink, flexShrink: 1 }]}>{target.displayName}</Text>
      </View>
      <Text style={[styles.caption, { color: colors.muted }]}>{state.owner?.backends.find((backend) => backend.backendId === target.backendId)?.displayName}</Text>
    </Pressable>)}
    {draft.targetId && !targetAvailable && <Banner text={mobileMessage(locale, "newTask.retainedProject")} colors={colors} />}
    {ownerReady && nativeBrowser && <NativeSessionPicker key={nativeBrowser.ownerKey} browser={nativeBrowser} colors={colors} locale={locale}
      disabled={state.busy || attachmentBusy || mentionBusy || voice.busy || retained !== undefined || pendingCreate}
      onOpened={() => {
        if (mountedRef.current && profileIdRef.current === profileId && draftRef.current.targetId === draft.targetId) onCreated();
      }} />}
    {ownerReady && restoringMode && (modeRequest.failed || !projectMode) && <View style={styles.field}>
      <Text accessibilityRole="alert" style={{ color: colors.negative }}>{locale === "zh-CN"
        ? "无法读取此项目的工作树模式。" : "Could not read this project’s Worktree mode."}</Text>
      {projectMode && <Action compact colors={colors} label={mobileMessage(locale, "automation.editor.worktreeReload")}
        onPress={() => requestProjectMode(draft.targetId)} />}
      <Action compact colors={colors} label={locale === "zh-CN" ? "仅本次使用主目录" : "Use the main directory this time"}
        onPress={() => setModeRequest(undefined)} />
    </View>}
    {ownerReady && !restoringMode && targetAvailable && (worktreeOwnerKey || draft.worktree) && <MobileNewTaskWorktree
      key={worktreeOwnerKey ?? `retained-${profileId}-${draft.targetId}`} ownerKey={worktreeOwnerKey}
      value={draft.worktree} colors={colors} locale={locale}
      onDemandBlocked={onDemandBlocked}
      checkout={worktreeOwnerKey && !draft.worktree ? client.newTaskProjectCheckout?.(draft.targetId) : undefined}
      onCheckoutBusy={setSwitchingProjectBranch} onReadySelection={setReadyWorktree}
      followSource={!draft.name && !draft.input.text && !draft.input.attachments.length && !retained && !pendingCreate}
      watchSource={(initial, signal) => client.watchTargetWorktreeSourcePreference(draft.targetId, initial, signal)}
      saveSource={(revision, sourceRef, signal) =>
        client.setTargetWorktreeSourcePreference(draft.targetId, revision, sourceRef, signal)}
      branchSync={sourceRef => client.newTaskBranchSync?.(draft.targetId, sourceRef)}
      disabled={!worktreeOwnerKey || state.busy || attachmentBusy || voice.busy || retained !== undefined || pendingCreate}
      load={signal => client.loadNewTaskWorktree(draft.targetId, signal)} onChange={(worktree, proof) => {
        const previous = draftRef.current;
        if (previous.targetId !== draft.targetId || profileIdRef.current !== profileId) return;
        patchDraft({ worktree });
        if (projectMode && (!!previous.worktree !== !!worktree || !!previous.worktree?.onDemand !== !!worktree?.onDemand)) {
          void projectMode.save(!worktree ? "main" : worktree.onDemand ? "on-demand" : "immediate", proof).catch(() => {
            if (mountedRef.current && profileIdRef.current === profileId && draftRef.current.targetId === draft.targetId) {
              setError(locale === "zh-CN" ? "未能在本机保存此项目的工作树模式。" : "Could not save this project’s Worktree mode on this phone.");
            }
          });
        }
      }} />}
    <Field label={mobileMessage(locale, "newTask.name")} value={draft.name} onChange={(name) => patchDraft({ name })}
      placeholder={mobileMessage(locale, "newTask.title")} colors={colors}
      editable={ownerReady && !state.busy && !attachmentBusy && !voice.busy && retained === undefined} maxLength={256} />
    <View style={styles.field}>
      <Text style={[styles.caption, { color: colors.muted }]}>{mobileMessage(locale, "newTask.firstMessage")}</Text>
      {pairedReady && pairedNotice && <View style={styles.queueCard}>
        <Text accessibilityLiveRegion="polite" style={{ color: colors.ink }}>{pairedLabels[pairedNotice.kind]}</Text>
        {pairedNotice.kind === "conflict" && <View style={styles.queueActions}>
          <Action compact colors={colors} label={pairedLabels.push} onPress={() => pairedNotice.resolve("push")} />
          <Action compact colors={colors} label={pairedLabels.pull} onPress={() => pairedNotice.resolve("pull")} />
        </View>}
      </View>}
      {(voice.available || voice.checking || voice.busy || sessionMentionControls || workspaceMentionControls || attachmentControls
        || ownerReady || draft.input.mentions.length > 0 || draft.input.atoms.length > 0
        || draft.input.attachments.length > 0) && <View style={styles.composerTools}>
        {(voice.available || voice.checking || voice.busy) && <MobileVoiceAction voice={voice} colors={colors} locale={locale}
          disabled={!ownerReady || !targetAvailable || state.busy || mentionBusy || attachmentBusy
            || state.status !== "connected" || retained !== undefined} />}
        {sessionMentionControls && <Action label={mobileMessage(locale, "composer.referenceTask")} colors={colors} compact
          disabled={!referencesEditable || draft.input.mentions.filter((mention) => mention.kind === "session").length >= 8}
          onPress={() => {
            setWorkspaceMentionsVisible(false);
            setSessionMentionError("");
            setSessionMentionsVisible(true);
          }} />}
        {workspaceMentionControls && <Action label={mobileMessage(locale, "composer.referenceWorkspace")} colors={colors} compact
          disabled={!referencesEditable}
          onPress={() => {
            setSessionMentionsVisible(false);
            setSessionMentionError("");
            setWorkspaceMentionsVisible(true);
          }} />}
        <Action label={mobileMessage(locale, "composer.pasteText")} colors={colors} compact disabled={!referencesEditable}
          onPress={() => void pasteClipboardText()} />
        {attachmentControls && <Action label={mobileMessage(locale, attachmentBusy ? "common.selecting" : "composer.attach")} colors={colors} compact
          disabled={!referencesEditable || draft.input.attachments.length >= attachmentControls.policy.maximumItems}
          onPress={() => void addAttachments("picker")} />}
        {attachmentControls && mobilePhotoLibrarySupported(attachmentControls.policy) && <Action label={mobileMessage(locale, "composer.photos")}
          colors={colors} compact
          disabled={!referencesEditable || draft.input.attachments.length >= attachmentControls.policy.maximumItems}
          onPress={openPhotoLibrary} />}
        {attachmentControls && mobileCameraCaptureSupported(attachmentControls.policy) && <Action label={mobileMessage(locale, "composer.takePhoto")}
          colors={colors} compact
          disabled={!referencesEditable || draft.input.attachments.length >= attachmentControls.policy.maximumItems}
          onPress={() => void addAttachments("camera")} />}
        {draft.input.mentions.length > 0 && <ScrollView horizontal keyboardShouldPersistTaps="handled"
          contentContainerStyle={styles.mentionChips} showsHorizontalScrollIndicator={false}>
          {draft.input.mentions.map((mention) => <Pressable key={mention.mentionId}
            accessibilityRole="button" accessibilityLabel={mobileMessage(locale, "composer.removeReference", {
              kind: mobileMessage(locale, mention.kind === "session" ? "composer.kind.task"
                : mention.kind === "workspace" && mention.directory ? "composer.kind.directory" : "composer.kind.file"),
              label: mention.displayText
            })}
            accessibilityHint={mobileMessage(locale, "composer.removeReferenceHint.newTask")}
            disabled={!referencesEditable} onPress={() => removeMention(mention.mentionId)}
            style={[styles.mentionChip, { borderColor: colors.border, backgroundColor: colors.brandBackground },
              !referencesEditable && styles.disabled]}>
            <Text style={[styles.mentionChipText, { color: colors.ink }]} numberOfLines={1}>
              {draft.input.text.slice(mention.start, mention.end)} ×
            </Text>
          </Pressable>)}
        </ScrollView>}
        <MobileComposerAtomChips atoms={draft.input.atoms} colors={colors} locale={locale}
          disabled={!referencesEditable} onOpen={setComposerAtomId} />
      </View>}
      <MobileAttachmentTray attachments={draft.input.attachments} colors={colors} locale={locale}
        imageMetadataOnly={attachmentControls?.policy.imageMetadataOnly}
        disabled={!referencesEditable} busy={attachmentBusy || state.busy} pendingCount={pastedImageCount}
        onPreview={(attachmentId) => void openImageEditor(attachmentId)} onRemove={removeAttachment} />
      <MobileComposerRichInput key={`new-task-rich-${profileId ?? "none"}-${draft.targetId}`}
        ref={composerInputRef} accessibilityLabel={mobileMessage(locale, "newTask.inputLabel")}
        accessibilityHint={mobileMessage(locale, "newTask.inputHint")}
        bordered draft={ownerReady ? draft.input : emptyMobileComposerDraft()} editable={referencesEditable}
        holdToTalk={{
          enabled: voiceSurfaceActive && referencesEditable && targetAvailable && !partnerCallActive && !composerComposing
            && !existingShareDestination && !pendingCreate && state.status === "connected",
          onText: (action, text) => {
            if (!mountedRef.current || !identity || client.state.activeProfileId !== identity.profileId
              || draftRef.current.targetId !== draft.targetId || !referencesEditableRef.current
              || !emptyHoldToTalkDraft(draftRef.current.input)) return;
            replaceInput(plainTextMobileComposerDraft(text), { start: text.length, end: text.length });
            if (action === "send" && client.state.status === "connected" && !client.state.busy) submit();
            if (action === "edit") composerInputRef.current?.focus();
          }
        }}
        height={composerHeight} locale={locale} maxHeight={260}
        ownerKey={`new-task\u001f${profileId ?? "none"}\u001f${draft.targetId}`}
        placeholder={mobileMessage(locale, ownerReady ? "newTask.placeholder" : "newTask.restoring")}
        selection={ownerReady ? composerSelection : { start: 0, end: 0 }} theme={composerTheme}
        onEdit={(result, sourceDraft) => {
          if (!referencesEditableRef.current || draftRef.current.input !== sourceDraft) {
            setError(mobileMessage(locale, "newTask.returnActive"));
            return;
          }
          replaceInput(result.draft, result.selection);
        }}
        onError={setError}
        onBlur={() => setComposerComposing(false)}
        onCompositionChange={setComposerComposing}
        onHeightChange={(nextHeight) => setComposerHeight(Math.max(132, Math.min(260, nextHeight)))}
        onOpenAtom={setComposerAtomId}
        onPasteImages={(request) => { void pasteClipboardImages(request); }}
        onPasteImagesCancel={cancelClipboardImagePaste}
        onPasteImagesStart={startClipboardImagePaste}
        onPasteText={(request) => { void pasteClipboardText(request); }}
        onSelectionChange={(nextSelection, sourceDraft) => {
          if (draftRef.current.input !== sourceDraft) return;
          selectionRef.current = nextSelection;
          setComposerSelection(nextSelection);
        }} />
    </View>
    {ownerReady && targetAvailable && client.newTaskModels && <MobileNewTaskModelSelector key={favoriteOwner ?? draft.targetId}
      models={client.newTaskModels(draft.targetId)}
      group={{ transport: groupCatalog, disclosure: groupDisclosure, value: draft.taskModelGroup?.groupId,
        onSelect: choice => { if (state.node?.serverId) patchDraft({ taskModelGroup: choice && { ...choice, targetId: draft.targetId, serverId: state.node.serverId } }); } }}
      providerUsageTransport={client.newTaskProviderUsageTransport?.(draft.targetId)}
      value={client.newTaskModelSelection(draft.targetId)} favorites={state.owner?.settings?.modelFavorites}
      colors={colors} locale={locale} disabled={state.busy || attachmentBusy || voice.busy || retained !== undefined || pendingCreate}
      onSelect={async selection => {
        const source = draftRef.current, ownerProfileId = profileIdRef.current;
        const targetId = await client.selectNewTaskModel(source.targetId, selection,
          () => mountedRef.current && profileIdRef.current === ownerProfileId && draftRef.current === source);
        if (!mountedRef.current || profileIdRef.current !== ownerProfileId || draftRef.current !== source) throw new Error(mobileMessage(locale, "newTask.returnActive"));
        patchDraft({ targetId, taskModelGroup: undefined });
      }}
      onFavorite={(selection, revision, removeId) => client.mutateNewTaskModelFavorite(
        draft.targetId, favoriteOwner, revision, selection, removeId)} />}
    {retained && <View accessibilityLiveRegion="polite" style={[styles.card, { backgroundColor: colors.brandBackground, borderColor: colors.border }]}>
      <Text style={[styles.label, { color: colors.ink }]}>{mobileMessage(locale,
        retained.phase === "creating" ? "newTask.creationRetained" : "newTask.messageRetained")}</Text>
      <Text style={[styles.caption, { color: colors.muted }]}>{retained.phase === "creating"
        ? mobileMessage(locale, "newTask.creationRecovery")
        : mobileMessage(locale, "newTask.deliveryRecovery")}</Text>
    </View>}
    <Action testID="newTask.submit" label={mobileMessage(locale, queueOffline ? "newTask.queueOffline" : state.busy ? "newTask.creatingAndSending" : "newTask.createAndSend")}
      disabled={!ownerReady || !draft.targetId || !targetAvailable || worktreeBlocked
        || (!draft.input.text.trim() && draft.input.attachments.length === 0)
        || state.busy || mentionBusy || attachmentBusy || voice.busy
        || retained !== undefined || (!queueOffline && (state.status !== "connected" || pendingCreate))}
      colors={colors} onPress={submit} />
    <Action label={mobileMessage(locale, "objective.new")} colors={colors}
      disabled={!ownerReady || !targetAvailable || worktreeBlocked
        || state.busy || attachmentBusy || voice.busy || retained !== undefined || pendingCreate}
      onPress={() => setNewObjectiveVisible(true)} />
    <Action label={mobileCollaborationCopy(locale)[collaborationForm ? "confirmed" : "configure"]} colors={colors}
      disabled={!ownerReady || !targetAvailable || !client.newTaskCollaborationOwnerKey?.(draft.targetId) || state.busy || attachmentBusy || voice.busy || retained !== undefined || pendingCreate}
      onPress={() => setNewCollaborationVisible(true)} />
    {collaborationForm && <Action label={mobileCollaborationCopy(locale).remove} colors={colors} disabled={state.busy || retained !== undefined}
      onPress={() => patchDraft({ collaboration: undefined })} />}
    <MobileCollaborationSheet visible={newCollaborationVisible} colors={colors} dark={colors.dark} locale={locale}
      disabled={!ownerReady || !targetAvailable || state.busy || attachmentBusy || voice.busy || retained !== undefined || pendingCreate}
      onClose={() => setNewCollaborationVisible(false)} storage={client.workerStorage?.()} configure={{
        ownerKey: client.newTaskCollaborationOwnerKey?.(draft.targetId) ?? "unavailable", profileId: profileId ?? "unavailable", execution: client.newTaskWorkerExecution?.(draft.targetId),
        targets: client.workerTargets?.() ?? [], initialTargetId: draft.targetId, initial: collaborationForm,
        submit: async form => {
          const currentIdentity = identity, source = draftRef.current, key = client.newTaskCollaborationOwnerKey?.(source.targetId);
          if (!currentIdentity || !key || profileIdRef.current !== currentIdentity.profileId) throw new Error(mobileMessage(locale, "newTask.returnActive"));
          const sourceScope = client.newTaskCollaborationScope?.(source.targetId, form.targetId, form.placement);
          if (!sourceScope) throw new Error(mobileMessage(locale, "newTask.returnActive"));
          const next = { ...source, collaboration: { ...form, sourceScope } }; mobileNewTaskDrafts.save(currentIdentity, next); await mobileNewTaskDrafts.flush(currentIdentity);
          if (!mountedRef.current || client.newTaskCollaborationOwnerKey?.(source.targetId) !== key || draftRef.current !== source) throw new Error(mobileMessage(locale, "newTask.returnActive"));
          draftRef.current = next; setDraft(next);
        }
      }} />
    <MobileObjectiveSheet key={`new-objective-${profileId ?? "none"}-${draft.targetId}`} visible={newObjectiveVisible}
      readDefaults={(owner, signal) => client.readObjectiveDefaults(owner, draft.targetId, signal)}
      colors={colors} dark={colors.dark} locale={locale} initialText={draft.input.text.trim()}
      disabled={!ownerReady || !targetAvailable || worktreeBlocked || state.busy || attachmentBusy || voice.busy || retained !== undefined || pendingCreate}
      onClose={() => setNewObjectiveVisible(false)} create={{
        ownerKey: client.newTaskObjectiveOwnerKey?.(draft.targetId) ?? "unavailable",
        submit: async input => {
          const currentIdentity = identity, source = draftRef.current, sourceOwner = client.newTaskObjectiveOwnerKey(source.targetId);
          if (!currentIdentity || !sourceOwner || worktreeBlocked || source.worktree !== draft.worktree) throw new Error(mobileMessage(locale, "newTask.returnActive"));
          mobileNewTaskDrafts.save(currentIdentity, source); await mobileNewTaskDrafts.flush(currentIdentity);
          if (client.newTaskObjectiveOwnerKey(source.targetId) !== sourceOwner) throw new Error(mobileMessage(locale, "newTask.returnActive"));
          const result = await client.create(source.targetId, source.name, source.input, input, source.collaboration, undefined, source.worktree,
            ...(source.taskModelGroup ? [source.taskModelGroup] as const : []));
          if (result.sessionId && mountedRef.current && client.state.activeProfileId === currentIdentity.profileId) {
            setNewObjectiveVisible(false); onCreated();
          } else if (!result.created) throw new Error(client.state.error || mobileMessage(locale, "objective.error"));
        }
      }} />
    {retained?.phase === "sending" && state.selectedId === retained.sessionId
      && <Action label={mobileMessage(locale, "newTask.openCreated")} onPress={onCreated} colors={colors} />}
    </>}
    {(error || state.error) && <Banner text={error || state.error || ""} colors={colors} />}
    {imageOutputNotice && <Notice text={imageOutputNotice} colors={colors} locale={locale}
      onDismiss={() => setImageOutputNotice("")} />}
    <PendingReceipts items={state.pending.filter((item) => item.kind === "create")} colors={colors} locale={locale}
      disabled={state.status !== "connected"} onError={setError} />
    {(pendingCreate || retained !== undefined) && <Action label={mobileMessage(locale, "newTask.checkRetained")} onPress={() => {
      setError("");
      void client.reconcile().then(() => {
        const current = identity ? mobileNewTaskDrafts.readSync(identity)?.submission : undefined;
        if (current?.phase === "sending" && client.state.selectedId === current.sessionId) onCreated();
      }).catch((failure) => setError(errorText(failure)));
    }} colors={colors} disabled={state.busy || state.status !== "connected"} />}
    <MobileSessionMentionSheet visible={sessionMentionsVisible && sessionMentionControls !== undefined} locale={locale}
      controls={sessionMentionControls} busy={state.busy || mentionBusy} error={sessionMentionError} colors={colors}
      onClose={() => { if (!mentionBusy) { setSessionMentionsVisible(false); setSessionMentionError(""); } }}
      onSelect={insertSessionMention} />
    <MobileWorkspaceMentionSheet visible={workspaceMentionsVisible && workspaceMentionControls !== undefined} locale={locale}
      controls={workspaceMentionControls} busy={state.busy || mentionBusy} colors={colors}
      onClose={() => setWorkspaceMentionsVisible(false)}
      onLoadDirectory={(surfaceOwnerKey, parentPath, signal) => client.listNewTaskWorkspaceMentionDirectory(
        draftRef.current.targetId,
        surfaceOwnerKey,
        parentPath,
        signal
      )}
      onLoadFileIndex={(surfaceOwnerKey, signal) => client.listNewTaskWorkspaceMentionFileIndex(
        draftRef.current.targetId,
        surfaceOwnerKey,
        signal
      )}
      onSelect={insertWorkspaceMention} />
    <MobilePhotoLibrarySheet visible={photoLibraryLease !== undefined} locale={locale}
      ownerKey={photoLibraryLease?.controls.surfaceOwnerKey}
      maximumSelection={Math.max(0, (photoLibraryLease?.controls.policy.maximumItems ?? 0)
        - draft.input.attachments.length)}
      colors={colors} library={mobilePhotoLibrary}
      onAdd={addPhotoLibraryAssets} onClose={closePhotoLibrary} />
    <MobileComposerAtomSheet atom={draft.input.atoms.find((atom) => atom.atomId === composerAtomId)} locale={locale}
      colors={colors} busy={!referencesEditable} onClose={() => setComposerAtomId(undefined)}
      onSavePaste={savePastedTextAtom} onRemove={removeComposerAtom} />
    {imageEditorLease && <MobileImageLightbox session={imageEditorLease.session} locale={locale}
      onOutputAction={async (action, decoded, rendered, signal) => {
        setImageOutputNotice("");
        setError("");
        try {
          const message = await performMobileImageOutput(imageEditorLease.session, action, decoded, rendered, signal, locale);
          if (!signal.aborted && mountedRef.current && imageEditorLeaseRef.current === imageEditorLease) {
            setImageOutputNotice(message);
          }
          return message;
        } catch (failure) {
          if (!signal.aborted && mountedRef.current) setError(errorText(failure));
          throw failure;
        }
      }}
      onNativeActivityChange={(active) => { attachmentNativeActivityRef.current = active; }}
      onClose={closeImageEditor} onSave={saveImageEditor} />}
  </ScrollView>;
}

interface MobileTaskMessageFocus extends MobileNativeIntentMessageFocus {
  readonly homeSourceKey?: string;
  readonly homeTaskSourceKey?: string | undefined;
}

interface MobileTaskSendFollow {
  readonly owner: { readonly sourceKey: string };
  readonly operationId: string;
  readonly list: FlatList<MobileWorkItem<TimelineRow>>;
  readonly listKey: string;
  readonly draftKey: string | undefined;
  window: MobileClient["state"]["window"];
  readonly messageFocusId?: number;
  consumedAnchor?: true;
  refreshCurrent?: () => boolean;
  seek?: { readonly index: number; waitingForMeasurement: boolean };
}

interface MobileTaskTimelineFollow {
  readonly sourceKey: string;
  position: "unmeasured" | "latest" | "earlier";
  motion: "idle" | "dragging" | "released" | "momentum";
  initialRequested?: boolean;
  offset?: number;
  dragStart?: number;
  viewportHeight?: number;
  earlierRequested?: string;
  streamingWhenUnpinned?: ReadonlySet<string>;
  pendingTailOperation?: string;
  reply?: MobileReplyFollow;
  measurement?: { readonly width: number; readonly height: number; readonly older: MobileClient["state"]["older"] };
  tail?: { readonly row: TimelineRow; readonly older: MobileClient["state"]["older"] };
}

export function TaskScreen({ colors, state, locale, onBack, onTaskLinkBack, onHome, onNew, onFiles, onOpenPartnerThread, onRemoteDesktop, focusComposer, onComposerFocused, onTaskSharing,
  messageFocus, onMessageFocusConsumed, readingPosition, onReadingPositionHandled, onOpenDerivationOrigin, partnerSettingsEntry, onPartnerSettingsEntryConsumed, homeNavigation, onWallpaperFocus,
  voiceSurfaceActive = true, allowScreenPresentation = false }: ScreenProps & {
  onTaskLinkBack?: () => void;
  onBack: () => void; onHome: () => void; onNew: () => void; onFiles: (source?: MobileFilesComposerSource) => void;
  onOpenPartnerThread: (preview: NonNullable<TimelineRow["partnerPrivatePreview"]>) => void;
  onRemoteDesktop: (targetDeviceId: string, inputWindow?: MobileInputHandoffWindow) => void;
  onTaskSharing?: () => void;
  focusComposer: boolean; onComposerFocused: () => void;
  messageFocus?: MobileTaskMessageFocus;
  onMessageFocusConsumed?: (focus: MobileNativeIntentMessageFocus) => void;
  readingPosition?: MobileTaskReadingPosition;
  onReadingPositionHandled?: (position: MobileTaskReadingPosition) => void;
  onOpenDerivationOrigin: (authorityKey: string, signal: AbortSignal) => Promise<boolean>;
  onWallpaperFocus?: (focus?: WallpaperFocus) => void;
  partnerSettingsEntry?: { readonly profileId: string; readonly sessionId: string; readonly partnerId: string };
  onPartnerSettingsEntryConsumed?: () => void;
  homeNavigation?: TaskHomeNavigationProps;
  voiceSurfaceActive?: boolean;
  allowScreenPresentation?: boolean;
}) {
  useMobileTaskActivityView(state.taskSource?.kind === "joined" ? undefined : state.selectedId);
  const taskDraftProfileId = client.taskDraftProfileId();
  const initialDraftIdentity = taskDraftProfileId && state.selectedId
    ? { profileId: taskDraftProfileId!, sessionId: state.selectedId }
    : undefined;
  const initialComposerDraft = initialDraftIdentity ? mobileComposerDrafts.readSync(initialDraftIdentity) : null;
  const [draft, setDraft] = useState<MobileComposerDraft>(() => initialComposerDraft ?? emptyMobileComposerDraft());
  const [composerSelection, setComposerSelection] = useState<MobileComposerSelection>(() => ({
    start: initialComposerDraft?.text.length ?? 0,
    end: initialComposerDraft?.text.length ?? 0
  }));
  const [loadedDraftKey, setLoadedDraftKey] = useState(() => initialDraftIdentity
    ? mobileComposerDraftIdentityKey(initialDraftIdentity)
    : undefined);
  const [draftReady, setDraftReady] = useState(() => initialDraftIdentity === undefined
    || mobileComposerDrafts.readSync(initialDraftIdentity) !== null);
  const [localError, setLocalError] = useState("");
  const [optimisticUserRows, setOptimisticUserRows] = useState<readonly MobileOptimisticUserRow[]>([]);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerMounted, setDrawerMounted] = useState(false);
  const drawerMountedRef = useRef(drawerMounted);
  drawerMountedRef.current = drawerMounted;
  const [navigationBusy, setNavigationBusy] = useState(false);
  const [localHomeView, setLocalHomeView] = useState<MobileHomeViewState>({ search: "", statusFilter: "active" });
  const localHomeScrollOffsets = useRef(new Map<string, number>());
  const fallbackHomeMenuRef = useRef<View>(null);
  const [fallbackHomeSearchFocus, setFallbackHomeSearchFocus] = useState(0);
  const taskHomeNavigatorRef = useRef<MobileTaskHomeNavigation | null>(null);
  const taskHomeNavigationPortsRef = useRef<Pick<MobileTaskHomeNavigationPorts, "readScope" | "prepare" | "execute"> | null>(null);
  if (taskHomeNavigatorRef.current === null) taskHomeNavigatorRef.current = new MobileTaskHomeNavigation({
    readScope: () => taskHomeNavigationPortsRef.current?.readScope(),
    close: () => setDrawerOpen(false),
    prepare: (current, intent) => taskHomeNavigationPortsRef.current!.prepare(current, intent),
    execute: (intent, current) => taskHomeNavigationPortsRef.current!.execute(intent, current),
    failed: (error) => { if (taskMountedRef.current) setLocalError(errorText(error)); },
    changed: () => { if (taskMountedRef.current) setNavigationBusy(taskHomeNavigatorRef.current!.busy); }
  });
  const taskHomeNavigator = taskHomeNavigatorRef.current;
  const [messageAction, setMessageAction] = useState<{ readonly sessionId: string; readonly row: TimelineRow;
    readonly profileId: string | undefined; readonly ownerKey: string | undefined;
    readonly reference?: MobileMessageReferenceLease;
    readonly referenceSource?: Pick<ScreenProps["state"], "owner" | "detail" | "taskSource">;
    readonly queueLease?: MobileQueueEditLease }>();
  const [messageActionsVisible, setMessageActionsVisible] = useState(false);
  const [taskActionsVisible, setTaskActionsVisible] = useState(false);
  const [renameTask, setRenameTask] = useState<{ readonly ownerKey: string; readonly name: string }>();
  const taskMetadataOccurrence = useRef(0);
  const [quoteSelection, setQuoteSelection] = useState<{
    readonly lease: MobileQuoteSelectionLease;
    readonly draft: MobileComposerDraft;
    readonly draftIdentityKey: string;
    readonly queueLease?: MobileQueueEditLease;
  }>();
  const [composerAtomId, setComposerAtomId] = useState<string>();
  const [queueEdit, setQueueEdit] = useState<{
    readonly lease: MobileQueueEditLease;
    readonly profileId: string;
    readonly stashedDraft: MobileComposerDraft;
    readonly textSplices: QueueTextEditSplice[];
  }>();
  const [composerContentHeight, setComposerContentHeight] = useState(composerMinimumInputHeight);
  const [composerManualHeight, setComposerManualHeight] = useState<number | null>(null);
  const initialInteractions = state.status === "connected" ? client.taskInteractions() : [];
  const [selectedInteractionId, setSelectedInteractionId] = useState<string | undefined>(initialInteractions[0]?.interactionId);
  const [interactionVisible, setInteractionVisible] = useState(initialInteractions.length > 0);
  const [runtimeControlsVisible, setRuntimeControlsVisible] = useState(false);
  const [sharedBackendChoices, setSharedBackendChoices] = useState(false);
  const [partnerSettingsOwner, setPartnerSettingsOwner] = useState<string>();
  const [partnerGlanceOwner, setPartnerGlanceOwner] = useState<string>();
  const [partnerHome, setPartnerHome] = useState<{ readonly api: import("@joko/contracts").PartnerHomeApi; readonly partnerId: string; readonly revision: bigint; readonly inputHandoff: boolean }>();
  const [partnerLearningEntry, setPartnerLearningEntry] = useState<{ readonly owner: string;
    readonly destination: PartnerLearningSettingsDestination; readonly messageId: string; readonly completionEventId: string }
    | { readonly owner: string; readonly destination: "memory"; readonly source: "workspace" }>();
  const [partnerOutputsShell, setPartnerOutputsShell] = useState<{ readonly identity: string; readonly owner: string;
    readonly partner: MobilePartnerProfileSnapshot["partner"]; readonly transport: MobilePartnerProfileTransport }>();
  const [taskTagsVisible, setTaskTagsVisible] = useState(false);
  const [contextVisible, setContextVisible] = useState(false);
  const [objectiveVisible, setObjectiveVisible] = useState(false);
  const [collaborationVisible, setCollaborationVisible] = useState(false);
  const objectiveDraftLease = useRef<{ readonly identity: MobileComposerDraftIdentity; readonly draft: MobileComposerDraft; readonly ownerKey: string } | undefined>(undefined);
  const [nativeTreeVisible, setNativeTreeVisible] = useState(false);
  const [sessionMentionsVisible, setSessionMentionsVisible] = useState(false);
  const [sessionMentionError, setSessionMentionError] = useState("");
  const [workspaceMentionsVisible, setWorkspaceMentionsVisible] = useState(false);
  const [catalogMentionsVisible, setCatalogMentionsVisible] = useState(false);
  const [composerComposing, setComposerComposing] = useState(false);
  const [composerFocused, setComposerFocused] = useState(false);
  const [runtimeCommandLoad, setRuntimeCommandLoad] = useState<MobileRuntimeCommandLoadState>({ status: "loading" });
  const [runtimeCommandSelectedIndex, setRuntimeCommandSelectedIndex] = useState(0);
  const [runtimeCommandDismissal, setRuntimeCommandDismissal] = useState<MobileRuntimeCommandDismissal>();
  const [runtimeCommandDraftLease, setRuntimeCommandDraftLease] = useState<MobileRuntimeCommandDraftLease>();
  const [runtimeCommandCommitting, setRuntimeCommandCommitting] = useState(false);
  const [appCommandRunning, setAppCommandRunning] = useState(false);
  const [commandHelpItems, setCommandHelpItems] = useState<readonly MobileCommandPaletteCandidate[]>();
  const [attachmentBusy, setAttachmentBusy] = useState(false);
  const [pastedImageCount, setPastedImageCount] = useState(0);
  const [galleryOpening, setGalleryOpening] = useState(false);
  const [composerNotice, setComposerNotice] = useState("");
  const [copyBusy, setCopyBusy] = useState(false);
  const [fileShareBusy, setFileShareBusy] = useState(false);
  const [fileShareProgress, setFileShareProgress] = useState<MobileFileShareProgress>();
  const [timelinePreviewSource, setTimelinePreviewSource] = useState<MobileTimelineArtifact>();
  const [messageFocusHighlight, setMessageFocusHighlight] = useState<string>();
  const [replyQuoteFocus, setReplyQuoteFocus] = useState<{ readonly ownerKey: string; readonly generation: string; readonly focus: MobileNativeIntentMessageFocus }>();
  const quoteDisplay = useSyncExternalStore(listener => mobileReplyQuotePreferences.subscribe(listener), () => mobileReplyQuotePreferences.snapshot);
  useEffect(() => { void mobileReplyQuotePreferences.hydrate(); }, []);
  const [searchOwner, setSearchOwner] = useState<string>();
  const [searchFocus, setSearchFocus] = useState<MobileConversationSearchHit & { readonly scope: string }>();
  const searchFocusRef = useRef(searchFocus); searchFocusRef.current = searchFocus;
  const searchFooterRef = useRef({ scope: "", y: undefined as number | undefined, items: new Map<string, number>() });
  const searchOwnerRef = useRef({ scope: "", open: false });
  const searchScrollRef = useRef<{ readonly scope: string; readonly index: number; retried: boolean; timer?: ReturnType<typeof setTimeout> } | undefined>(undefined);
  const [photoLibraryLease, setPhotoLibraryLease] = useState<MobilePhotoLibraryLease>();
  const [imageEditorLease, setImageEditorLease] = useState<MobileComposerImageEditorLease>();
  const interactionSurfaceOwnerRef = useRef<string | undefined>(
    state.activeProfileId && state.selectedId ? `${taskDraftProfileId}\u001f${state.selectedId}` : undefined
  );
  const interactionDraftsRef = useRef<{ readonly ownerKey?: string; readonly values: ReadonlyMap<string, MobileInteractionDraftIdentity> }>({
    values: new Map()
  });
  const queueEditRef = useRef(queueEdit);
  const composerInputRef = useRef<MobileComposerRichInputHandle>(null);
  const queueInputRef = useRef<TextInput>(null);
  const composerDraftRef = useRef(draft);
  const composerSelectionRef = useRef(composerSelection);
  const draftIdentityRef = useRef<MobileComposerDraftIdentity | undefined>(initialDraftIdentity);
  const taskMountedRef = useRef(true);
  const newerHistoryRef = useRef<AbortController | undefined>(undefined);
  const focusPage = useRef<{ edge: string; load(): void } | undefined>(undefined);
  const copyGenerationRef = useRef(0);
  const copyInFlightRef = useRef(false);
  const timelineListRef = useRef<FlatList<MobileWorkItem<TimelineRow>>>(null);
  const initialTimelineTailRef = useRef<{ readonly ownerKey: string; requested: boolean; finished: boolean } | undefined>(undefined);
  const latestSendFollowRef = useRef<MobileTaskSendFollow | undefined>(undefined);
  const ownedSendRefreshRef = useRef<MobileTaskSendFollow | undefined>(undefined);
  const [acceptedSendFollowId, setAcceptedSendFollowId] = useState<string>();
  const latestTimelineFollowRef = useRef<MobileTaskTimelineFollow | undefined>(undefined);
  const [timelineForegroundEpoch, setTimelineForegroundEpoch] = useState(0);
  const [newTimelineMessages, setNewTimelineMessages] = useState<MobileTaskTimelineFollow>();
  const timelineViewportRef = useRef<View>(null);
  const queueViewportRef = useRef<View>(null);
  const partnerConversationTransport = client.partnerConversationTransport();
  const partnerIdentity = useMobilePartnerIdentity(partnerConversationTransport);
  const wallpaperPartnerId = partnerIdentity.partner?.partnerId;
  useLayoutEffect(() => {
    if (!onWallpaperFocus || !partnerConversationTransport || !wallpaperPartnerId) return;
    onWallpaperFocus({ ownerKey: partnerConversationTransport.ownerKey, partnerId: wallpaperPartnerId });
    return () => onWallpaperFocus(undefined);
  }, [onWallpaperFocus, partnerConversationTransport?.ownerKey, wallpaperPartnerId]);
  const partnerCall = useMobilePartnerVoice();
  const partnerGlanceApi = useMemo(() => partnerConversationTransport ? client.partnerAutonomyApi?.(partnerConversationTransport.ownerKey) : undefined,
    [client, partnerConversationTransport?.ownerKey, state.status]);
  const partnerGlanceHomeApi = useMemo(() => partnerConversationTransport ? client.partnerHomeApi() : undefined, [client, partnerConversationTransport?.ownerKey, state.status]);
  const [visiblePartnerRows, setVisiblePartnerRows] = useState<{
    readonly ownerKey?: string; readonly ids: ReadonlySet<string>;
  }>({ ids: new Set() });
  const [imageViewportPulse, setImageViewportPulse] = useState(0);
  const [timelineVisibility, setTimelineVisibility] = useState<{
    key: string; source: string | undefined; events: ReadonlyMap<string, string>;
  }>();
  const timelineViewability = useRef({ itemVisiblePercentThreshold: 1, minimumViewTime: 80 }).current;
  const screenshotMessageViewsRef = useRef(new Map<string, View>());
  const visibleReadingRow = useRef<{ readonly owner: string; readonly row: TimelineRow | undefined } | undefined>(undefined);
  const readingScrollMetrics = useRef<{ readonly owner: string; readonly nearLatest: boolean } | undefined>(undefined);
  const readingMeasurement = useRef<AbortController | undefined>(undefined);
  const recordReadingPosition = useRef<(() => void) | undefined>(undefined);
  const [readyReadingPosition, setReadyReadingPosition] = useState<{
    readonly position: MobileTaskReadingPosition; readonly owner: string;
  }>();
  const messageFocusRetryRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const messageFocusRetryKeyRef = useRef<string | undefined>(undefined);
  const composerPasteEditableRef = useRef(false);
  const composerComposingRef = useRef(false);
  const composerFocusedRef = useRef(false);
  const runtimeCommandControlsRef = useRef(client.taskRuntimeCommandControls());
  const runtimeCommandAbortRef = useRef<AbortController | undefined>(undefined);
  const runtimeCommandCommitAbortRef = useRef<AbortController | undefined>(undefined);
  const runtimeCommandRequestRef = useRef(0);
  const runtimeCommandPaletteRef = useRef<MobileRuntimeCommandPaletteSnapshot>({
    visible: false,
    items: [],
    selectedIndex: 0,
    status: "loading"
  });
  const runtimeCommandCommittingRef = useRef(false);
  const composerTheme = useMemo(() => mobileComposerRichTheme(colors), [colors]);
  const keyboard = useMobileKeyboardState();
  const safeArea = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const adaptiveWindow = useMobileAdaptiveWindow();
  const draftIdentity = taskDraftProfileId && state.selectedId
    ? { profileId: taskDraftProfileId!, sessionId: state.selectedId }
    : undefined;
  const draftIdentityKey = draftIdentity ? mobileComposerDraftIdentityKey(draftIdentity) : undefined;
  const timelineOwnerKey = `${draftIdentityKey ?? ""}\u001f${partnerConversationTransport?.ownerKey ?? ""}`;
  const sendRefresh = ownedSendRefreshRef.current;
  // The original list survives this send's connecting state while its transport is unavailable.
  const timelineListKey = state.status === "connecting" && partnerConversationTransport === undefined
    && sendRefresh && sendRefresh.draftKey === draftIdentityKey && sendRefresh.refreshCurrent?.()
    ? sendRefresh.listKey : timelineOwnerKey;
  const focusLayout = useMemo(() => new MobileMessageFocus(), [timelineListKey]);
  const reduceFocusMotion = useReducedMotion(true);
  useLayoutEffect(() => { focusLayout.reducedMotion = reduceFocusMotion !== false; }, [focusLayout, reduceFocusMotion]);
  const FocusCell = useMemo<FlatListProps<MobileWorkItem<TimelineRow>>["CellRendererComponent"]>(() =>
    function TimelineCell({ item, style, onLayout, onFocusCapture, children }) {
      useLayoutEffect(() => () => { focusLayout.cells.delete(item.id); }, [item.id]);
      const cellProps = { style, onFocusCapture };
      return <View {...cellProps} onLayout={event => {
        const { y, height } = event.nativeEvent.layout;
        focusLayout.measure(item.id, y, height);
        onLayout?.(event);
      }}>{children}</View>;
    }, [focusLayout]);
  const visibleTimelineRows = timelineVisibility?.key === timelineOwnerKey ? timelineVisibility.events : undefined;
  const onTimelineRowsVisible = useMemo(() => ({ viewableItems }: { readonly viewableItems: readonly { readonly item: MobileWorkItem<TimelineRow>; readonly isViewable: boolean }[] }) => {
    const source = client.taskHeaderSourceKey();
    const events = new Map<string, string>();
    const collect = (item: MobileWorkItem<TimelineRow>): void => {
      if (isWorkGroup(item)) item.children.forEach(collect);
      else events.set(item.id, item.eventId);
    };
    for (const { item, isViewable } of viewableItems) if (isViewable) collect(item);
    const next = new Set(events.keys());
    const first = viewableItems.find(({ item, isViewable }) => isViewable && !isWorkGroup(item) && mobileMessageShareable(item))?.item;
    visibleReadingRow.current = { owner: timelineOwnerKey, row: first && !isWorkGroup(first) ? first : undefined };
    recordReadingPosition.current?.();
    setTimelineVisibility((previous) => previous?.key === timelineOwnerKey && previous.source === source
      && previous.events.size === events.size && [...events].every(([id, event]) => previous.events.get(id) === event)
      ? previous : { key: timelineOwnerKey, source, events });
    setVisiblePartnerRows((previous) => previous.ownerKey === partnerConversationTransport?.ownerKey
      && previous.ids.size === next.size && [...next].every((id) => previous.ids.has(id)) ? previous
      : { ownerKey: partnerConversationTransport?.ownerKey, ids: next });
  }, [timelineOwnerKey, partnerConversationTransport?.ownerKey]);
  draftIdentityRef.current = draftIdentity;
  useEffect(() => {
    copyGenerationRef.current += 1;
    setComposerNotice("");
    setOptimisticUserRows([]);
  }, [draftIdentityKey]);
  const imageGallery = useMobileImageGallery(locale, (nextDraft) => {
    const identity = draftIdentityRef.current;
    if (!identity || mobileComposerDraftIdentityKey(identity) !== draftIdentityKey) return;
    composerDraftRef.current = nextDraft;
    setDraft(nextDraft);
    setComposerNotice(mobileMessage(locale, "task.imageAdded"));
    setTimeout(() => composerInputRef.current?.focus(), 0);
  });
  const galleryOwnerRef = useRef(draftIdentityKey);
  const composerBounds = computeComposerResizeBounds({
    windowHeight: height,
    keyboardHeight: keyboard.height,
    composerChromeHeight: 76 + safeArea.top + (keyboard.visible ? 0 : safeArea.bottom)
  });
  const composerHeight = resolveComposerHeight({
    contentHeight: composerContentHeight,
    manualHeight: composerManualHeight,
    automaticMaximumHeight: composerAutomaticMaximumHeight,
    bounds: composerBounds
  });
  const composerBoundsRef = useRef(composerBounds);
  const composerHeightRef = useRef(composerHeight.visibleHeight);
  const composerContentHeightRef = useRef(composerContentHeight);
  const composerDragStartRef = useRef(composerHeight.visibleHeight);
  const composerDraggedHeightRef = useRef(composerHeight.visibleHeight);
  composerBoundsRef.current = composerBounds;
  composerHeightRef.current = composerHeight.visibleHeight;
  composerContentHeightRef.current = composerContentHeight;
  const composerResizeResponder = useMemo(() => PanResponder.create(buildComposerResizeGestureConfig({
    onGrant: () => {
      composerDragStartRef.current = composerHeightRef.current;
      composerDraggedHeightRef.current = composerHeightRef.current;
    },
    onMove: (translationY) => {
      const next = resizeComposerHeight({
        startHeight: composerDragStartRef.current,
        translationY,
        bounds: composerBoundsRef.current
      });
      composerDraggedHeightRef.current = next;
      setComposerManualHeight(next);
    },
    onEnd: (translationY) => {
      const draggedHeight = resizeComposerHeight({
        startHeight: composerDragStartRef.current,
        translationY,
        bounds: composerBoundsRef.current
      });
      composerDraggedHeightRef.current = draggedHeight;
      setComposerManualHeight(settleComposerHeight({
        draggedHeight,
        contentHeight: composerContentHeightRef.current,
        bounds: composerBoundsRef.current
      }));
      if (shouldDismissComposerKeyboard({
        draggedHeight,
        translationY,
        bounds: composerBoundsRef.current
      })) Keyboard.dismiss();
    }
  })), []);
  const homeLayout = buildMobileHomeNavigationLayout({ windowWidth: width, windowHeight: height, safeInsets: safeArea,
    windowGeometry: adaptiveWindow });
  const consumedBottomInset = Math.max(safeArea.bottom, adaptiveWindow.insets.bottom);
  const controlsRegion = mobileTaskControlsRegion({ geometry: adaptiveWindow,
    detailLeft: Math.max(safeArea.left, adaptiveWindow.insets.left) + homeLayout.sidebarWidth + homeLayout.sidebarGap,
    detailWidth: homeLayout.detailWidth, keyboardHeight: keyboard.height, consumedBottomInset });
  const drawerWidthRef = useRef(homeLayout.drawerWidth || 300);
  if (homeLayout.drawerWidth) drawerWidthRef.current = homeLayout.drawerWidth;
  const drawerMenuRef = useRef<View>(null);
  const session = state.detail?.sessions.find((item) => item.sessionId === state.selectedId)
    || (state.taskSource?.kind === "joined" ? undefined : state.owner?.sessions.find((item) => item.sessionId === state.selectedId));
  const headerSourceKey = client.taskHeaderSourceKey();
  // The selected task owns Back. Refreshing its command authority can briefly
  // retire the runtime key while this same task remains on screen.
  const headerCommandOwner = headerSourceKey ?? JSON.stringify([state.owner?.generation?.toString(), session?.backendId,
    session?.targetId, session?.nativeBinding?.runtimeGeneration?.toString()]);
  const joinedSource = state.taskSource?.kind === "joined" ? state.taskSource : undefined;
  // The iOS side bar addresses native commands by index, including Back. Retire
  // the entire bar before another authority can act on its old indexes.
  const headerNavigationKey = JSON.stringify([mobileHomeSourceKey(state), state.selectedId,
    joinedSource && [joinedSource.homeServerId, joinedSource.homeProfileId, joinedSource.homeOrigin, joinedSource.joined?.joinId],
    Platform.OS === "ios" && adaptiveWindow.barEdge !== "none" ? headerCommandOwner : null]);
  const observedRole = useMobileTaskHeaderRole(client, headerSourceKey);
  const headerRole = session && isWorkerHistory(session) ? { ...observedRole, role: "worker" as const } : observedRole;
  const workerReadOnly = headerRole.role === "worker";
  const taskMetadataContext = useRef({ sourceKey: headerSourceKey, role: headerRole.role, partner: !!partnerIdentity.partner });
  taskMetadataContext.current = { sourceKey: headerSourceKey, role: headerRole.role, partner: !!partnerIdentity.partner };
  const taskMetadataCurrent = (key: string): boolean => {
    const current = taskMetadataContext.current;
    return taskMountedRef.current && AppState.currentState === "active" && client.state.status === "connected"
      && client.state.taskSource?.kind !== "joined" && current.sourceKey === key && client.taskHeaderSourceKey() === key
      && current.role !== undefined && current.role !== "worker" && !current.partner;
  };
  const mutateTaskMetadata = (key: string, action: () => Promise<boolean>): void => {
    if (!taskMetadataCurrent(key) || client.state.busy) return;
    taskMetadataOccurrence.current++; setLocalError("");
    void action().catch(error => { if (taskMetadataCurrent(key)) setLocalError(errorText(error, locale)); });
  };
  const deleteCurrentTask = (): void => {
    if (!headerSourceKey || !session || !taskMetadataCurrent(headerSourceKey)) return;
    const key = headerSourceKey, sessionId = session.sessionId, occurrence = ++taskMetadataOccurrence.current;
    Alert.alert(mobileMessage(locale, "home.deleteTitle", { name: session.displayName || mobileMessage(locale, "home.untitledTask") }),
      mobileMessage(locale, "home.deleteBody"), [
        { text: mobileMessage(locale, "common.cancel"), style: "cancel", onPress: () => {
          if (taskMetadataOccurrence.current === occurrence) taskMetadataOccurrence.current++;
        } },
        { text: mobileMessage(locale, "common.deleteTask"), style: "destructive", onPress: () => {
          if (taskMetadataOccurrence.current === occurrence) mutateTaskMetadata(key, () => client.deleteSession(sessionId));
        } }
      ], { cancelable: true, onDismiss: () => { if (taskMetadataOccurrence.current === occurrence) taskMetadataOccurrence.current++; } });
  };
  const confirmCancelTaskOutbox = (original: MobileTaskOutboxRecord): void => {
    const profileId = client.state.activeProfileId, sessionId = client.state.selectedId;
    if (!profileId || !sessionId) return;
    if (!client.taskOutboxItems().includes(original)) return;
    Alert.alert(mobileMessage(locale, "task.outboxRemoveTitle"), mobileMessage(locale, "task.outboxRemoveBody"), [
      { text: mobileMessage(locale, "common.cancel"), style: "cancel" },
      { text: mobileMessage(locale, "common.remove"), style: "destructive", onPress: () => {
        if (!taskMountedRef.current || client.state.activeProfileId !== profileId || client.state.selectedId !== sessionId) return;
        const latest = client.taskOutboxItems().find(candidate => sameMobileTaskOutboxAttempt(candidate, original));
        if (!latest || !["staging", "queued", "failed"].includes(latest.state)
          || latest.attempted && latest.failureKind !== "rejected") return;
        void client.cancelTaskOutbox(original).catch(error => setLocalError(errorText(error)));
      } }
    ]);
  };
  const confirmDismissOptimisticUserRow = (targetSessionId: string, operationId: string): void => {
    const profileId = client.state.activeProfileId;
    Alert.alert(mobileMessage(locale, "task.outboxRemoveTitle"), mobileMessage(locale, "task.outboxRemoveBody"), [
      { text: mobileMessage(locale, "common.cancel"), style: "cancel" },
      { text: mobileMessage(locale, "common.remove"), style: "destructive", onPress: () => {
        if (client.state.activeProfileId !== profileId || client.state.selectedId !== targetSessionId) return;
        setOptimisticUserRows(rows => retireMobileOptimisticUserRow(rows, targetSessionId, operationId));
      } }
    ]);
  };
  useEffect(() => {
    taskMetadataOccurrence.current++; setRenameTask(undefined);
    const listener = AppState.addEventListener("change", value => {
      if (value !== "active") { taskMetadataOccurrence.current++; setRenameTask(undefined); }
    });
    return () => { taskMetadataOccurrence.current++; listener.remove(); };
  }, [headerSourceKey, headerRole.role, state.status, session?.displayName]);
  const newTaskInSystemBar = Platform.OS === "ios" && adaptiveWindow.barEdge !== "none" && homeLayout.mode === "persistent";
  const remoteDesktopControllerDeviceId = state.saved.find((profile) => profile.profileId === state.activeProfileId)?.deviceId;
  const remoteDesktopDeviceId = mobileRemoteDesktopSessionDeviceId(session,
    state.detail?.targets.length ? state.detail.targets : state.owner?.targets ?? [], remoteDesktopControllerDeviceId);
  const actualSessionStreaming = state.status === "connected" && session?.state === SessionState.RUNNING;
  const blockOwnerKey = JSON.stringify([taskDraftProfileId ?? "", state.selectedId ?? "", session?.backendId ?? "",
    session?.targetId ?? "", session?.nativeBinding?.runtimeGeneration.toString() ?? ""]);
  const quoteFocus = replyQuoteFocus && replyQuoteFocus.ownerKey === headerSourceKey && replyQuoteFocus.generation === session?.nativeBinding?.runtimeGeneration.toString()
    ? replyQuoteFocus.focus : undefined;
  const activeMessageFocus = (quoteFocus ?? messageFocus)?.sessionId === state.selectedId ? quoteFocus ?? messageFocus : undefined;
  const historyView = useMobileHistoryViewport(state,
    headerSourceKey && state.status === "connected" && state.taskSource?.kind !== "joined" && partnerIdentity.ready
      ? JSON.stringify([headerSourceKey, blockOwnerKey, timelineListKey, timelineForegroundEpoch]) : undefined,
    activeMessageFocus ? JSON.stringify([activeMessageFocus.requestId, activeMessageFocus.messageId, activeMessageFocus.messageEventId])
      : readingPosition?.eventId);
  const delegatedControls = state.status === "connected" ? client.taskDelegatedControls() : undefined;
  const taskTimelineEvents = useMemo(() => [
    ...(state.window === undefined ? state.older : []),
    ...(state.detail?.timeline ?? []),
    ...state.live
  ], [state.detail?.timeline, state.live, state.older, state.window]);
  const codexReconnect = useMemo(() => actualSessionStreaming && state.window === undefined
    ? mobileCodexReconnect(taskTimelineEvents, state.selectedId, session?.nativeBinding?.runtimeGeneration, state.detail?.generation, state.detail?.runs ?? [])
    : undefined, [actualSessionStreaming, session?.nativeBinding?.runtimeGeneration, state.detail?.generation, state.detail?.runs, state.selectedId, state.window, taskTimelineEvents]);
  const delegated = useMobileDelegatedTasks(client, delegatedControls, taskTimelineEvents, state.detail?.backgroundTasks);
  const delegatedEntries = useMemo(() => delegatedControls && delegated.ownerKey === delegatedControls.surfaceOwnerKey
    ? delegated.entries : [], [delegated.entries, delegated.ownerKey, delegatedControls?.surfaceOwnerKey]);
  const delegatedAffinity = useMemo(() => mobileDelegatedTimelineAffinity(state.selectedId ?? "",
    delegatedControls?.generation ?? state.detail?.generation ?? 0n, historyView.window ?? taskTimelineEvents, delegatedEntries),
  [delegatedControls?.generation, delegatedEntries, state.detail?.generation, state.selectedId, historyView.window, taskTimelineEvents]);
  const inlinePlans = useMemo(() => projectMobileInlinePlans(historyView.window ?? taskTimelineEvents, {
    sessionId: state.selectedId ?? "", generation: state.detail?.generation ?? 0n,
    nativeGeneration: session?.nativeBinding?.runtimeGeneration ?? 0n
  }, actualSessionStreaming && historyView.window === undefined),
  [actualSessionStreaming, session?.nativeBinding?.runtimeGeneration, state.detail?.generation, state.selectedId, historyView.window, taskTimelineEvents]);
  const sharedParticipantLabel = mobileMessage(locale, "task.sharedParticipant");
  const latestObservedRows = useMemo(() => timelineRows(taskTimelineEvents, actualSessionStreaming, state.detail?.runs, sharedParticipantLabel),
    [actualSessionStreaming, sharedParticipantLabel, state.detail?.runs, taskTimelineEvents]);
  const observedRows = useMemo(() => historyView.window === undefined
    ? latestObservedRows
    : timelineRows([...historyView.window, ...taskTimelineEvents.filter(event => event.payload?.kind.case === "runChanged")], false, state.detail?.runs, sharedParticipantLabel),
  [latestObservedRows, sharedParticipantLabel, state.detail?.runs, historyView.window, taskTimelineEvents]);
  const localOutbox = client.taskOutboxItems?.() ?? [];
  const unsentOutbox = localOutbox.filter(record => record.state !== "accepted");
  const outboxOwnerCurrent = localOutbox.length === 0 || client.taskOutboxOwnerCurrent();
  const optimisticOwnerKey = state.status === "connected" || state.status === "offline" ? client.taskPresentationOwnerKey(state.status === "offline") : undefined;
  const ownerOptimisticRows = useMemo(() => state.status === "connecting"
    ? optimisticUserRows
    : optimisticOwnerKey === undefined
      ? []
      : optimisticUserRows.filter((entry) => entry.ownerKey === optimisticOwnerKey),
  [optimisticOwnerKey, optimisticUserRows, state.status]);
  const messageRows = useMemo(() => state.window !== undefined
    ? observedRows
    : optimisticOwnerKey === undefined && state.status !== "connecting"
      ? projectMobilePendingOutboxRows(observedRows, localOutbox.filter(record => record.state === "accepted"), state.status === "connected", taskTimelineEvents)
    : projectMobilePendingOutboxRows(projectMobileOptimisticUserRows(
        observedRows,
        ownerOptimisticRows,
        optimisticOwnerKey ?? ownerOptimisticRows[0]?.ownerKey ?? "",
        state.selectedId ?? ""
      ), outboxOwnerCurrent ? localOutbox : [], state.status === "connected", taskTimelineEvents),
  [localOutbox, observedRows, optimisticOwnerKey, ownerOptimisticRows, outboxOwnerCurrent, state.selectedId, state.status, state.window, taskTimelineEvents]);
  const rows = useMemo(() => {
    const rawRows = mobilePublicConversationInputs(messageRows, partnerIdentity.partner?.partnerId).flatMap((row) => {
      const attached = delegatedAffinity.byEventId.get(row.eventId);
      if (delegatedAffinity.suppressedMetadataEventIds.has(row.eventId) && !attached?.length) return [];
      const persistentTask = attached?.some((entry) => ["queued", "running", "waiting"].includes(projectMobileDelegated(entry).state));
      return [persistentTask || attached?.length ? { ...row, ...(persistentTask ? { persistentTask: true } : {}),
        partnerDelivery: true } : row];
    });
    const sourceRows = new Map(rawRows.map((row) => [row.id, row]));
    const planRows = inlinePlans.cards.map((plan): TimelineRow => {
      const source = sourceRows.get(plan.sourceToolScopeKeys.at(-1) ?? "");
      return { id: plan.identity, eventId: plan.eventId, sequence: plan.sequence, planSequence: plan.sequence, plan,
        label: mobilePlanMessage(locale, "title", { completed: plan.completed, total: plan.total }),
        text: "", kind: "activity", completed: !plan.streaming,
        ...(source?.ownerScope === undefined ? {} : { ownerScope: source.ownerScope }),
        ...(source?.runScope === undefined ? {} : { runScope: source.runScope }) };
    });
    return [...rawRows, ...planRows];
  }, [delegatedAffinity, inlinePlans, locale, messageRows, partnerIdentity.partner?.partnerId]);
  const workRows = useMemo(() => mobileWorkItems(rows, actualSessionStreaming && state.window === undefined),
    [actualSessionStreaming, rows, state.window]);
  const partnerWorking = state.status === "connected" && session !== undefined
    && [SessionState.RUNNING, SessionState.WAITING, SessionState.RECOVERING].includes(session.state);
  const partnerRows = useMemo(() => partnerIdentity.partner
    ? mobilePartnerConversationRows(workRows, partnerWorking && state.window === undefined, partnerIdentity.partner.partnerId)
    : undefined, [partnerWorking, partnerIdentity.partner?.partnerId, state.window, workRows]);
  const displayRows = !partnerIdentity.ready ? [] : partnerRows ?? workRows;
  const privatePeers = useMobilePartnerPeers(client.partnerDirectoryTransport(), partnerConversationTransport?.ownerKey,
    rows.some(row => row.partnerPrivatePreview !== undefined), state.status === "connected"
      && partnerIdentity.partner !== undefined && AppState.currentState === "active", partnerIdentity.retrySequence);
  const searchScope = JSON.stringify([blockOwnerKey, partnerConversationTransport?.ownerKey ?? "", state.status]);
  const searchVisible = searchOwner === searchScope;
  searchOwnerRef.current = { scope: searchScope, open: searchVisible };
  if (searchFooterRef.current.scope !== searchScope) searchFooterRef.current = { scope: searchScope, y: undefined, items: new Map() };
  const scrollSearchFooter = (): boolean => {
    const focus = searchFocusRef.current, footer = searchFooterRef.current;
    if (!searchOwnerRef.current.open || searchOwnerRef.current.scope !== searchScope || focus?.scope !== searchScope || footer.scope !== searchScope) return false;
    const y = footer.items.get(focus.itemKey);
    if (footer.y === undefined || y === undefined) return false;
    timelineListRef.current?.scrollToOffset({ offset: Math.max(0, footer.y + y - 20), animated: false }); return true;
  };
  const openConversationSearch = (): void => {
    if (!partnerIdentity.ready || !state.detail || AppState.currentState !== "active") return;
    latestSendFollowRef.current = undefined;
    Keyboard.dismiss(); setMessageFocusHighlight(undefined); setSearchOwner(searchScope);
  };
  const focusSearchHit = (hit: MobileConversationSearchHit | undefined): void => {
    if (!searchOwnerRef.current.open || searchOwnerRef.current.scope !== searchScope) return;
    if (hit === undefined) {
      const flight = searchScrollRef.current;
      if (flight?.timer !== undefined) clearTimeout(flight.timer);
      searchScrollRef.current = undefined;
      searchFocusRef.current = undefined;
      setSearchFocus(undefined);
      return;
    }
    for (const key of mobileWorkExpansionKeys(displayRows, (row) => row.id === hit.sourceKey)) mobileExpandedBlockStore.setExpanded(blockOwnerKey, key, true);
    const source = rows.find((row) => row.id === hit.sourceKey);
    if (source?.plan !== undefined) mobileExpandedBlockStore.setExpanded(blockOwnerKey, source.plan.identity, true, true);
    const controls = client.taskDelegatedControls();
    if (controls) {
      const attached = source === undefined ? [] : delegatedAffinity.byEventId.get(source.eventId) ?? [];
      for (const entry of [...attached, ...delegatedAffinity.orphanEntries.filter((item) => item.key === hit.sourceKey)])
        mobileExpandedBlockStore.setExpanded(controls.surfaceOwnerKey, entry.key, true);
    }
    setSearchFocus({ ...hit, scope: searchScope });
  };
  const searchFocusIndex = searchFocus?.scope === searchScope ? displayRows.findIndex((item) => item.id === searchFocus.itemKey) : -1;
  const searchFooterFocus = searchFocus?.scope === searchScope && delegatedAffinity.orphanEntries.some((entry) => searchFocus.itemKey === `delegated/${entry.key}`);
  useEffect(() => {
    if (!searchVisible || searchFocusIndex < 0 && !searchFooterFocus) return;
    const flight = { scope: searchScope, index: searchFocusIndex, retried: false, timer: undefined as ReturnType<typeof setTimeout> | undefined };
    searchScrollRef.current = flight;
    const frame = requestAnimationFrame(() => {
      if (searchScrollRef.current !== flight || !searchOwnerRef.current.open || searchOwnerRef.current.scope !== flight.scope) return;
      if (searchFooterFocus) { if (!scrollSearchFooter()) timelineListRef.current?.scrollToEnd({ animated: false }); }
      else timelineListRef.current?.scrollToIndex({ index: flight.index, animated: false, viewPosition: 0.2 });
    });
    return () => { cancelAnimationFrame(frame); if (flight.timer !== undefined) clearTimeout(flight.timer); if (searchScrollRef.current === flight) searchScrollRef.current = undefined; };
  }, [searchVisible, searchScope, searchFocusIndex, searchFocus?.sourceKey, searchFooterFocus]);
  useEffect(() => { setSearchOwner(undefined); setSearchFocus(undefined); }, [searchScope]);
  const partnerTimeGroups = useMemo(() => mobilePartnerTimeGroups(partnerRows ?? []), [partnerRows]);
  const chasingHiddenHistory = useMobileHiddenHistory({ scope: `${partnerConversationTransport?.ownerKey ?? ""}\u001f${state.window === undefined ? "latest" : `window/${state.window.at(-1)?.eventId ?? ""}`}`,
    enabled: partnerIdentity.ready && partnerRows !== undefined && state.status === "connected" && !state.busy
      && !drawerMounted && !partnerSettingsOwner && !imageGallery.view,
    visibleCount: displayRows.length, hasEarlier: !state.historyEnd, loading: state.historyBusy,
    cursor: state.before ? `${state.before.generation}/${state.before.sequence}/${state.before.opaqueToken}` : undefined
  }, async () => {
    try { await client.older(); }
    catch (error) { if (taskMountedRef.current) setLocalError(errorText(error)); throw error; }
  });
  const activeOptimisticOperationIds = useMemo(() => new Set([
    ...state.pending.filter((item) => item.kind === "send" && item.sessionId === state.selectedId
      && item.state === "accepted").map((item) => item.operationId),
    ...mobileOptimisticActiveOperationIds(state.detail?.queueItems ?? [], state.selectedId)
  ]), [state.detail?.queueItems, state.pending, state.selectedId]);
  useEffect(() => {
    if (state.status === "connecting") return;
    if (!state.selectedId || !optimisticOwnerKey) {
      setOptimisticUserRows((current) => current.length === 0 ? current : []);
      return;
    }
    setOptimisticUserRows((current) => reconcileMobileOptimisticUserRows(
      current,
      latestObservedRows,
      optimisticOwnerKey,
      state.selectedId!,
      activeOptimisticOperationIds
    ));
  }, [activeOptimisticOperationIds, latestObservedRows, optimisticOwnerKey, optimisticUserRows,
    state.selectedId, state.status]);
  const requestedReadingPosition = readingPosition?.sessionId === state.selectedId ? readingPosition : undefined;
  const ordinaryReadingTask = headerRole.role === "ordinary" && partnerIdentity.ready && !partnerIdentity.partner;
  const useReadingPosition = requestedReadingPosition !== undefined && activeMessageFocus === undefined && !focusComposer && !searchVisible;
  useEffect(() => {
    if (!requestedReadingPosition) return;
    if (!useReadingPosition || (headerRole.role !== undefined && partnerIdentity.ready && !ordinaryReadingTask)) {
      onReadingPositionHandled?.(requestedReadingPosition);
      return;
    }
    if (!ordinaryReadingTask || !headerSourceKey) return;
    const abort = new AbortController();
    void client.restoreTaskReadingPosition(requestedReadingPosition, abort.signal).then(found => {
      if (abort.signal.aborted) return;
      if (found) setReadyReadingPosition({ position: requestedReadingPosition, owner: headerSourceKey });
      else onReadingPositionHandled?.(requestedReadingPosition);
    }).catch(() => { if (!abort.signal.aborted) onReadingPositionHandled?.(requestedReadingPosition); });
    return () => abort.abort();
  }, [headerRole.role, headerSourceKey, onReadingPositionHandled, ordinaryReadingTask, partnerIdentity.ready,
    requestedReadingPosition, useReadingPosition]);
  const readingFocus = useReadingPosition && readyReadingPosition && readyReadingPosition.position === requestedReadingPosition
    && readyReadingPosition.owner === headerSourceKey ? readyReadingPosition.position : undefined;
  const readingFocusOwner = readingFocus ? headerSourceKey : undefined;
  const messageFocusIndex = activeMessageFocus === undefined && readingFocus === undefined
    ? -1
    : displayRows.findIndex((item) => mobileWorkContains(item,
      (row) => activeMessageFocus ? mobileNativeIntentMessageMatches(activeMessageFocus, row)
        : readingFocus !== undefined && row.id === readingFocus.messageId && row.eventId === readingFocus.eventId));
  const messageFocusKey = messageFocusIndex < 0 ? undefined : activeMessageFocus
    ? `${activeMessageFocus.requestId}\u001f${activeMessageFocus.messageId}\u001f${activeMessageFocus.messageEventId ?? ""}`
    : JSON.stringify(["reading-position", headerSourceKey, readingFocus?.eventId]);
  const focusedRowId = displayRows[messageFocusIndex]?.id;
  const activeMessageFocusId = activeMessageFocus?.requestId;
  const interruptFocus = useCallback(() => {
    focusLayout.cancel(messageFocusKey);
    if (messageFocusRetryRef.current !== undefined) clearTimeout(messageFocusRetryRef.current);
    messageFocusRetryRef.current = undefined;
  }, [focusLayout, messageFocusKey]);
  // Only an exact, visible home body hit on the ordinary list can release its own anchor.
  const homeFocus = messageFocus?.homeTaskSourceKey && activeMessageFocus === messageFocus ? messageFocus : undefined;
  const locatedHomeFocus = useRef<MobileTaskMessageFocus | undefined>(undefined);
  useLayoutEffect(() => {
    if (!homeFocus || !ordinaryReadingTask || homeFocus.homeTaskSourceKey !== headerSourceKey
      || state.window !== undefined || messageFocusIndex < 0 || state.status !== "connected" || state.taskSource?.kind === "joined") {
      locatedHomeFocus.current = undefined;
    } else if (homeFocus.messageEventId && timelineVisibility?.source === headerSourceKey
      && visibleTimelineRows?.get(homeFocus.messageId) === homeFocus.messageEventId) {
      locatedHomeFocus.current = homeFocus;
    }
  }, [homeFocus, headerSourceKey, ordinaryReadingTask, messageFocusIndex, state.window, state.status, state.taskSource?.kind,
    timelineVisibility, visibleTimelineRows]);
  const sendFollowSource = state.status === "connected" && state.taskSource?.kind !== "joined"
    && partnerIdentity.ready && !partnerIdentity.partner && headerRole.role === "ordinary" && !searchVisible
    ? headerSourceKey : undefined;
  const sendFollowOwner = useMemo(() => sendFollowSource ? { sourceKey: sendFollowSource } : undefined,
    [sendFollowSource, timelineListKey]);
  const currentSendFollow = useCallback((request: MobileTaskSendFollow): boolean =>
    taskMountedRef.current && AppState.currentState === "active" && client.state.status === "connected"
    && client.state.window === undefined && latestSendFollowRef.current === request && timelineListRef.current === request.list
    && (client.taskHeaderSourceKey() === request.owner.sourceKey || request.refreshCurrent?.() === true), []);
  const acceptedFollow = latestSendFollowRef.current;
  const hasAcceptedFollow = acceptedFollow !== undefined && acceptedFollow.operationId === acceptedSendFollowId && state.window === undefined
    && sendFollowOwner !== undefined && (acceptedFollow.owner === sendFollowOwner || acceptedFollow.refreshCurrent?.() === true);
  const sendFollowIndex = hasAcceptedFollow ? displayRows.findLastIndex(row => !isWorkGroup(row) && row.kind === "user"
    && !row.internalInput && (!acceptedFollow.consumedAnchor || row.operationId === acceptedFollow.operationId)) : -1;
  const followedUser = displayRows[sendFollowIndex];
  const sendFollowTarget = hasAcceptedFollow && followedUser !== undefined && !isWorkGroup(followedUser)
    && followedUser.operationId === acceptedFollow.operationId
    && followedUser.pendingSend?.phase !== "failed" && followedUser.pendingSend?.phase !== "unknown" ? followedUser : undefined;
  const sendFollowVisible = sendFollowTarget !== undefined && visibleTimelineRows?.has(sendFollowTarget.id) === true;
  useLayoutEffect(() => {
    const request = latestSendFollowRef.current;
    if (request && (request.list !== timelineListRef.current
      || state.window !== request.window
      || activeMessageFocusId !== request.messageFocusId && !(request.consumedAnchor && activeMessageFocusId === undefined)
      || request.owner !== sendFollowOwner && (!request.refreshCurrent?.() || state.status === "offline" || searchVisible
        || partnerIdentity.partner !== undefined || headerRole.role !== undefined && headerRole.role !== "ordinary"))) {
      latestSendFollowRef.current = undefined;
    }
  }, [sendFollowOwner, timelineListKey, state.status, state.window, activeMessageFocusId, searchVisible, partnerIdentity.partner, headerRole.role]);
  const retireSendFollowForTimeline = (): void => {
    const request = latestSendFollowRef.current;
    if (request && request.list === timelineListRef.current && request.listKey === timelineListKey) latestSendFollowRef.current = undefined;
    const follow = currentTimelineFollow();
    if (follow) follow.pendingTailOperation = undefined;
  };
  useLayoutEffect(() => {
    if (!hasAcceptedFollow || !currentSendFollow(acceptedFollow)) return;
    interruptFocus();
    if (sendFollowTarget === undefined) {
      if (acceptedFollow.seek || latestObservedRows.some(row => row.kind === "user" && row.operationId === acceptedFollow.operationId)) {
        latestSendFollowRef.current = undefined;
      }
      return;
    }
    // Native scrollToIndex can land at the bottom without a drag. Wait for
    // that measurement before resuming the stream for this accepted send.
    const follow = latestTimelineFollowRef.current;
    if (follow && !acceptedFollow.consumedAnchor && follow.sourceKey === acceptedFollow.owner.sourceKey
      && follow.position !== "latest") follow.pendingTailOperation = acceptedFollow.operationId;
    if (sendFollowVisible) {
      latestSendFollowRef.current = undefined;
      return;
    }
    if (acceptedFollow.seek) return;
    const seek = { index: sendFollowIndex, waitingForMeasurement: false };
    acceptedFollow.seek = seek;
    acceptedFollow.list.scrollToIndex({ index: sendFollowIndex, animated: false, viewPosition: 0.2 });
    if (!seek.waitingForMeasurement && latestSendFollowRef.current === acceptedFollow) latestSendFollowRef.current = undefined;
  }, [acceptedFollow, currentSendFollow, hasAcceptedFollow, interruptFocus, latestObservedRows, sendFollowIndex, sendFollowTarget, sendFollowVisible]);
  const focusedWorkKey = JSON.stringify(activeMessageFocus === undefined ? [] : mobileWorkExpansionKeys(displayRows,
    (row) => mobileNativeIntentMessageMatches(activeMessageFocus, row)));
  useEffect(() => {
    for (const key of JSON.parse(focusedWorkKey) as string[]) mobileExpandedBlockStore.setExpanded(blockOwnerKey, key, true);
  }, [blockOwnerKey, focusedWorkKey]);
  useEffect(() => {
    if (messageFocusKey === undefined || messageFocusIndex < 0 || !focusedRowId) {
      setMessageFocusHighlight(undefined);
      if (readingFocus) onReadingPositionHandled?.(readingFocus);
      return;
    }
    messageFocusRetryKeyRef.current = undefined;
    setMessageFocusHighlight(readingFocus ? undefined : messageFocusKey);
    const lifecycle = AppState.addEventListener("change", (status) => {
      if (status !== "active") interruptFocus();
    });
    let sought = false;
    let requestedEdge: string | undefined;
    const frame = requestAnimationFrame(() => {
      const list = timelineListRef.current;
      if (!list || !taskMountedRef.current || AppState.currentState !== "active" || focusLayout.interrupted(messageFocusKey)
        || client.taskHeaderSourceKey() !== headerSourceKey) return;
      const follow = latestTimelineFollowRef.current;
      if (readingFocus && follow && follow.sourceKey === readingFocusOwner) follow.position = "earlier";
      const position = readingFocus ? { animated: false, viewPosition: 0, viewOffset: readingFocus.viewOffset }
        : focusLayout.start(messageFocusKey, focusedRowId, offset => {
          if (taskMountedRef.current && list === timelineListRef.current && AppState.currentState === "active"
            && client.taskHeaderSourceKey() === headerSourceKey) list.scrollToOffset({ offset, animated: false });
        }, truncated => {
          if (!focusPage.current && !newerHistoryRef.current) return false;
          if (!taskMountedRef.current || list !== timelineListRef.current || AppState.currentState !== "active"
            || client.taskHeaderSourceKey() !== headerSourceKey) return false;
          const page = focusPage.current;
          if (newerHistoryRef.current || client.state.historyBusy) return true;
          if (truncated && page && page.edge !== requestedEdge && page.edge === client.state.window?.at(-1)?.eventId) {
            requestedEdge = page.edge;
            page.load();
          }
          return !!newerHistoryRef.current;
        });
      if (!position) return;
      list.scrollToIndex({ index: messageFocusIndex, ...position });
      sought = true;
      if (readingFocus && messageFocusRetryKeyRef.current === undefined) onReadingPositionHandled?.(readingFocus);
    });
    const highlightTimer = readingFocus ? undefined : setTimeout(() => {
      setMessageFocusHighlight((current) => current === messageFocusKey ? undefined : current);
      if (sought && homeFocus?.homeTaskSourceKey && locatedHomeFocus.current === homeFocus
        && taskMetadataCurrent(homeFocus.homeTaskSourceKey) && client.state.selectedId === homeFocus.sessionId
        && mobileHomeSourceKey(client.state) === homeFocus.homeSourceKey && client.state.window === undefined
        && latestSendFollowRef.current?.messageFocusId !== homeFocus.requestId) onMessageFocusConsumed?.(homeFocus);
    }, 3_000);
    return () => {
      lifecycle.remove();
      cancelAnimationFrame(frame);
      focusLayout.cancel();
      clearTimeout(highlightTimer);
      if (messageFocusRetryRef.current !== undefined) clearTimeout(messageFocusRetryRef.current);
      messageFocusRetryRef.current = undefined;
      messageFocusRetryKeyRef.current = undefined;
    };
  }, [homeFocus, messageFocusIndex, messageFocusKey, onReadingPositionHandled, readingFocus, readingFocusOwner, focusLayout, focusedRowId, headerSourceKey, interruptFocus]);
  const unknown = state.pending.some((item) => item.kind === "send" && item.sessionId === state.selectedId && item.state === "unknown");
  const queueItems = client.taskQueueItems();
  const queueSteerRunId = client.taskQueueSteerRunId();
  const retryableQueueItems = workerReadOnly ? [] : client.taskRetryableQueueItems();
  const pluginContinuation = workerReadOnly ? undefined : client.taskPluginContinuationTransport?.();
  const sharedQueueResume = state.taskSource?.kind === "joined" ? client.taskSharedQueueResumeControl() : undefined;
  const composerAvailable = state.status === "connected" || client.canQueueTaskInput?.() === true;
  const advertisedQueueCapabilities = client.taskQueueCapabilities();
  const queueCapabilities = workerReadOnly ? { ...advertisedQueueCapabilities, edit: false, cancel: false, reorder: false } : advertisedQueueCapabilities;
  const interactions = state.status === "connected" ? client.taskInteractions() : [];
  const resolveDisplayedInteraction = interactions.length > 0 ? client.captureTaskInteractionResolver() : undefined;
  const inputHandoffApi = state.status === "connected" && !workerReadOnly ? client.taskInputHandoffApi?.() : undefined;
  const runtimeControls = state.status === "connected" ? client.taskRuntimeControls() : undefined;
  useEffect(() => {
    if (!runtimeControls || !client.refreshTaskRuntimeSelection || workerReadOnly) return;
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async (): Promise<void> => {
      try {
        const pending = await client.refreshTaskRuntimeSelection();
        if (current && pending) timer = setTimeout(() => { void read(); }, 2_000);
      } catch { /* Retain the last exact-owner display until the next foreground read. */ }
    };
    void read();
    return () => { current = false; if (timer) clearTimeout(timer); };
  }, [runtimeControls?.surfaceOwnerKey, runtimeControls?.pendingModel?.key, runtimeControlsVisible, workerReadOnly]);
  const providerUsageTransport = state.status === "connected" ? client.taskProviderUsageTransport() : undefined;
  const usageProviders = providerUsageTransport?.providers.filter(provider => provider.providerId === session?.model?.model?.providerId) ?? [];
  const usageProvider = usageProviders.length === 1 ? usageProviders[0] : undefined;
  const usageModelId = session?.model?.model?.modelId;
  const usageModelSources = usageProvider && usageModelId ? state.owner?.models.filter(model => model.backendId === usageProvider.backendId
    && model.key?.providerId === usageProvider.providerId && model.key?.modelId === usageModelId) ?? [] : [];
  const usageModelSource = usageModelSources.length === 1 ? usageModelSources[0]?.source : undefined;
  const taskAccountUsage = useMobileAccountUsage(providerUsageTransport, taskActionsVisible,
    usageProvider ? [usageProvider.providerId] : []);
  const runtimeControlsOwnerRef = useRef(runtimeControls?.surfaceOwnerKey);
  const contextControls = state.status === "connected" ? client.taskContextControls() : undefined;
  const objectiveApi = state.status === "connected" && partnerIdentity.ready && !partnerIdentity.partner
    && headerRole.role !== undefined && headerRole.role !== "worker" ? client.taskObjectiveApi?.() : undefined;
  const collaborationApi = state.status === "connected" && partnerIdentity.ready && !partnerIdentity.partner
    && headerRole.role !== undefined ? client.taskCollaborationApi?.() : undefined;
  useEffect(() => {
    setCollaborationVisible(false); if (!collaborationApi) return;
    const controller = new AbortController();
    void collaborationApi.restore(controller.signal).then(form => { if (form && !controller.signal.aborted) setCollaborationVisible(true); }).catch(() => undefined);
    return () => controller.abort();
  }, [collaborationApi?.ownerKey]);
  const contextOwnerRef = useRef(contextControls?.surfaceOwnerKey);
  useEffect(() => {
    setObjectiveVisible(false); objectiveDraftLease.current = undefined;
    if (!objectiveApi) return;
    const controller = new AbortController();
    void objectiveApi.restore(controller.signal).then(input => {
      if (!input || controller.signal.aborted) return;
      setObjectiveVisible(true);
    }).catch(failure => { if (!controller.signal.aborted) setLocalError(errorText(failure)); });
    return () => controller.abort();
  }, [objectiveApi?.ownerKey]);
  const nativeTreeControls = state.status === "connected" ? client.taskNativeTreeControls() : undefined;
  const cloneControls = state.status === "connected" ? client.taskCloneControls() : undefined;
  const sideChatControls = state.status === "connected" && !partnerIdentity.partner && !workerReadOnly
    ? client.taskSideChatControls() : undefined;
  const [sideChatsVisible, setSideChatsVisible] = useState(false);
  const sideChatsOwner = useRef<string | undefined>(undefined);
  const [cloneVisible, setCloneVisible] = useState(false);
  const [forkEventId, setForkEventId] = useState<string>();
  const forkControls = state.status === "connected" && forkEventId ? client.taskMessageForkControls(forkEventId) : undefined;
  const [rewindEventId, setRewindEventId] = useState<string>();
  const rewindControls = state.status === "connected" && rewindEventId ? client.taskMessageRewindControls(rewindEventId) : undefined;
  const nativeTreeOwnerRef = useRef(nativeTreeControls?.surfaceOwnerKey);
  const sessionMentionControls = state.status === "connected" ? client.taskSessionMentionControls() : undefined;
  const sessionMentionOwnerRef = useRef(sessionMentionControls?.surfaceOwnerKey);
  const workspaceMentionControls = state.status === "connected" ? client.taskWorkspaceMentionControls() : undefined;
  const workspaceMentionOwnerRef = useRef(workspaceMentionControls?.surfaceOwnerKey);
  const queueDirectoryControls = queueEdit && workspaceMentionControls?.policy.queueDirectories === true ? {
    ...workspaceMentionControls, policy: { files: false, directories: true, lineRanges: false, queueDirectories: true as const }
  } : undefined;
  const catalogMentionControls = state.status === "connected" ? client.taskCatalogMentionControls() : undefined;
  const catalogMentionOwnerRef = useRef(catalogMentionControls?.surfaceOwnerKey);
  const appCommandControls = state.status === "connected" ? client.taskAppCommandControls() : undefined;
  const runtimeCommandControls = state.status === "connected" ? client.taskRuntimeCommandControls() : undefined;
  runtimeCommandControlsRef.current = runtimeCommandControls;
  const runtimeCommandObservationKey = JSON.stringify([
    ...(state.owner?.runtimeCommands ?? []),
    ...(state.detail?.runtimeCommands ?? [])
  ].filter((command) => command.sessionId === state.selectedId).map((command) => [
    command.commandId,
    command.name,
    command.description,
    command.source,
    command.resourceId,
    command.inputMode,
    command.loaded
  ]));
  const voiceTransport = state.status === "connected" ? client.taskVoiceTransport() : undefined;
  const useTaskSpeakerFilter = state.taskSource?.kind !== "joined";
  const attachmentControls = composerAvailable ? client.taskAttachmentControls(true) : undefined;
  const attachmentOwnerRef = useRef(attachmentControls?.surfaceOwnerKey);
  const attachmentGenerationRef = useRef(0);
  const attachmentNativeActivityRef = useRef(false);
  const attachmentAbortRef = useRef<AbortController | undefined>(undefined);
  const fileShareAbortRef = useRef<AbortController | undefined>(undefined);
  const imagePasteLeaseRef = useRef<MobileTaskImagePasteLease | undefined>(undefined);
  const photoLibraryLeaseRef = useRef<MobilePhotoLibraryLease | undefined>(undefined);
  const imageEditorLeaseRef = useRef<MobileComposerImageEditorLease | undefined>(undefined);
  composerDraftRef.current = draft;
  composerSelectionRef.current = composerSelection;
  composerComposingRef.current = composerComposing;
  composerFocusedRef.current = composerFocused;
  const closeImageEditor = useCallback(() => {
    const lease = imageEditorLeaseRef.current;
    if (!lease) return;
    client.cancelComposerImageEditor(lease.session.leaseId);
    imageEditorLeaseRef.current = undefined;
    setImageEditorLease(undefined);
    attachmentNativeActivityRef.current = false;
    attachmentGenerationRef.current += 1;
    attachmentOwnerRef.current = client.taskAttachmentControls(true)?.surfaceOwnerKey;
    setAttachmentBusy(false);
  }, []);
  const interactionOwnerKey = state.activeProfileId && state.selectedId
    ? `${taskDraftProfileId}\u001f${state.selectedId}`
    : undefined;
  const interactionDraftObservationReady = state.status === "connected"
    && state.detail?.sessions.some(candidate => candidate.sessionId === state.selectedId) === true;
  const interactionIdsKey = JSON.stringify(interactions.map((interaction) => [
    interaction.interactionId,
    interaction.backendId,
    interaction.targetId,
    interaction.kind.toString(10),
    interaction.request.case,
    interaction.generation.toString(10),
    interaction.version?.revision?.value.toString(10) ?? "0"
  ]));
  const activeInteractionId = interactions.some((interaction) => interaction.interactionId === selectedInteractionId)
    ? selectedInteractionId
    : interactions[0]?.interactionId;
  const activeInteraction = interactions.find((interaction) => interaction.interactionId === activeInteractionId);
  const interactionReceipt = state.pending.find((item) => activeInteractionId !== undefined && item.sessionId === state.selectedId
    && item.interactionId === activeInteractionId
    && (item.kind === "interaction-resolve" || item.kind === "interaction-dismiss"));
  const appCommandReceiptPending = state.pending.some((item) => item.sessionId === state.selectedId
    && ["session-shell", "session-reset", "session-review"].includes(item.kind));
  const composerOperationPending = appCommandRunning || appCommandReceiptPending;
  const runtimeControlPending = state.pending.some((item) => item.sessionId === state.selectedId
    && ["session-model", "session-permission", "session-plan", "session-compact", "session-branch"].includes(item.kind));
  const modelFavoritePending = state.pending.some((item) => item.kind === "model-favorite");
  const contextPending = runtimeControlPending;
  const nativeTreePending = runtimeControlPending;
  const runtimeControlsAvailable = runtimeControls !== undefined && (runtimeControls.canSwitchModel
    || runtimeControls.canSetEffort || runtimeControls.canSetFastMode
    || runtimeControls.canSetPermission || runtimeControls.canSetPlanMode);
  const queueMutationPending = state.pending.some((item) => item.sessionId === state.selectedId
    && ["queue-cancel", "queue-hold", "queue-edit-lock", "queue-edit", "queue-interaction-lock", "queue-reorder", "queue-retry"].includes(item.kind));
  const conversationShare = useMobileConversationShare({ client, rows: partnerRows ?? rows, locale,
    onNativeActivityChange: (active) => { attachmentNativeActivityRef.current = active; } });
  const memoryApi = useMemo(() => voiceSurfaceActive && !conversationShare.active && state.taskSource?.kind !== "joined"
    && !partnerIdentity.partner && state.status === "connected" ? client.savedMemoryApi?.() : undefined,
  [voiceSurfaceActive, conversationShare.active, state.taskSource?.kind, partnerIdentity.partner, state.status,
    state.owner, blockOwnerKey, timelineForegroundEpoch]);
  const readsForMessage = useMobileMemoryReads(memoryApi, state.selectedId, rows, actualSessionStreaming);
  const timelineFollowSource = activeMessageFocus === undefined && state.window === undefined && !conversationShare.active ? sendFollowSource : undefined;
  const timelineFollow = useMemo<MobileTaskTimelineFollow | undefined>(() => timelineFollowSource === undefined ? undefined
    : { sourceKey: timelineFollowSource, position: "unmeasured", motion: "idle" }, [timelineFollowSource, timelineListKey, timelineForegroundEpoch]);
  useLayoutEffect(() => {
    latestTimelineFollowRef.current = timelineFollow;
    return () => { if (latestTimelineFollowRef.current === timelineFollow) latestTimelineFollowRef.current = undefined; };
  }, [timelineFollow]);
  const currentTimelineFollow = useCallback(() => timelineFollow && latestTimelineFollowRef.current === timelineFollow
    && taskMountedRef.current && AppState.currentState === "active" && client.state.status === "connected"
    && client.state.window === undefined && client.taskHeaderSourceKey() === timelineFollow.sourceKey ? timelineFollow : undefined, [timelineFollow]);
  const earlierPagingAvailable = timelineFollow !== undefined && state.detail !== undefined && !searchVisible
    && !drawerMounted && !partnerSettingsOwner && !imageGallery.view;
  const visibleTimelineMessages = useMemo(() => displayRows.filter((row): row is TimelineRow => !isWorkGroup(row)
    && !row.optimistic && !row.workActivity && (row.kind === "user" || row.kind === "assistant")), [displayRows]);
  const stableTimelineMessages = useMemo(() => visibleTimelineMessages.filter(row => row.completed), [visibleTimelineMessages]);
  const inspectTimelineHandoff = () => {
    // Expanding an older event grows the list without appending a reply. Keep the
    // reader at that event even if the initial tail measurement is still pending.
    initialTimelineTail.finished = true;
    retireSendFollowForTimeline();
    const follow = currentTimelineFollow();
    if (!follow || follow.position === "earlier") return;
    follow.position = "earlier";
    if (follow.reply) follow.reply.mode = undefined;
    follow.streamingWhenUnpinned = new Set(visibleTimelineMessages.filter(row => !row.completed).map(row => row.id));
  };
  const workerDispatches = useMobileWorkerDispatches(!conversationShare.active && state.taskSource?.kind !== "joined"
    && headerRole.role !== "worker" ? collaborationApi?.workerDispatch : undefined, stableTimelineMessages, actualSessionStreaming);
  const tailReply = useMemo(() => timelineFollow && !interactions.length && !queueEdit && !useReadingPosition
    ? mobileTailReply(displayRows) : undefined, [displayRows, timelineFollow, interactions.length, queueEdit, useReadingPosition]);
  useLayoutEffect(() => {
    if (!timelineFollow) return;
    const previous = timelineFollow.reply;
    if (previous && tailReply && previous.turn.key === tailReply.key) {
      previous.turn = tailReply;
      return;
    }
    if (previous?.mode === "holding") setNewTimelineMessages(undefined);
    timelineFollow.reply = tailReply && { turn: tailReply, heights: new Map() };
  }, [timelineFollow, tailReply]);
  useLayoutEffect(() => {
    const follow = currentTimelineFollow();
    if (!follow) return;
    const previous = follow.tail, tail = stableTimelineMessages.at(-1);
    follow.tail = tail === undefined ? undefined : { row: tail, older: state.older };
    if (follow.position !== "earlier" || !previous || previous.older !== state.older || state.historyBusy || client.state.historyBusy || !tail
      || tail.sequence <= previous.row.sequence) return;
    const previousIndex = stableTimelineMessages.findIndex(row => row.id === previous.row.id && row.sequence === previous.row.sequence);
    if (previousIndex < 0) return;
    // Keep the original accepted-send seek in charge of its own user row.
    const appended = stableTimelineMessages.slice(previousIndex + 1).some(row => row.sequence > previous.row.sequence && !follow.streamingWhenUnpinned?.has(row.id)
      && (row.operationId === undefined || row.operationId !== acceptedSendFollowId && row.operationId !== acceptedFollow?.operationId
        && !ownerOptimisticRows.some(optimistic => optimistic.operationId === row.operationId)));
    if (appended) setNewTimelineMessages(follow);
  }, [acceptedFollow?.operationId, acceptedSendFollowId, currentTimelineFollow, ownerOptimisticRows,
    stableTimelineMessages, state.historyBusy, state.older]);
  const initialTailOwnerKey = JSON.stringify([mobileHomeSourceKey(state), timelineListKey]);
  if (initialTimelineTailRef.current?.ownerKey !== initialTailOwnerKey) {
    initialTimelineTailRef.current = { ownerKey: initialTailOwnerKey, requested: false, finished: false };
  }
  const initialTimelineTail = initialTimelineTailRef.current;
  if (activeMessageFocus !== undefined || readingFocus !== undefined && messageFocusIndex >= 0
    || searchVisible || state.window !== undefined || conversationShare.active) initialTimelineTail.finished = true;
  const observeReadingScroll = ({ contentOffset, contentSize, layoutMeasurement }: NativeScrollEvent): void => {
    if (layoutMeasurement.height > 0) readingScrollMetrics.current = { owner: timelineOwnerKey,
      nearLatest: contentSize.height - contentOffset.y - layoutMeasurement.height <= 16 };
  };
  recordReadingPosition.current = () => {
    const metrics = readingScrollMetrics.current;
    if (!headerSourceKey || !ordinaryReadingTask || useReadingPosition || activeMessageFocus || searchVisible || conversationShare.active
      || !initialTimelineTail.finished || !taskMountedRef.current || AppState.currentState !== "active"
      || state.historyBusy || client.state.historyBusy || metrics?.owner !== timelineOwnerKey
      || client.taskHeaderSourceKey() !== headerSourceKey) return;
    readingMeasurement.current?.abort();
    if (metrics.nearLatest && state.window === undefined) {
      client.rememberTaskReadingPosition(headerSourceKey);
      return;
    }
    const visible = visibleReadingRow.current;
    const row = visible?.owner === timelineOwnerKey ? visible.row : undefined;
    const viewport = timelineViewportRef.current;
    const message = row ? screenshotMessageViewsRef.current.get(row.id) : undefined;
    if (!row || !viewport || !message) return;
    const measurement = new AbortController();
    readingMeasurement.current = measurement;
    void Promise.all([measureMobileWindowFrame(viewport, measurement.signal), measureMobileWindowFrame(message, measurement.signal)])
      .then(([list, item]) => {
        if (!list || !item || measurement.signal.aborted || !taskMountedRef.current
          || viewport !== timelineViewportRef.current || visibleReadingRow.current !== visible
          || screenshotMessageViewsRef.current.get(row.id) !== message
          || item.y >= list.y + list.height || item.y + item.height <= list.y) return;
        client.rememberTaskReadingPosition(headerSourceKey, { messageId: row.id, eventId: row.eventId, viewOffset: item.y - list.y });
      }).finally(() => { if (readingMeasurement.current === measurement) readingMeasurement.current = undefined; });
  };
  const loadTimelineEarlier = (): void => {
    initialTimelineTail.finished = true;
    const owner = client.taskHeaderSourceKey();
    const window = client.state.window;
    void client.older().catch((error) => {
      if (taskMountedRef.current && client.taskHeaderSourceKey() === owner && client.state.window === window) setLocalError(errorText(error));
    });
  };
  const canLoadNewerHistory = historyView.hasNewer && partnerIdentity.ready && !partnerIdentity.partner
    && headerRole.role === "ordinary" && !conversationShare.active && !searchVisible;
  const loadTimelineNewer = (): void => {
    const window = client.state.window;
    if (!canLoadNewerHistory || historyView.held || !window || !client.state.windowHasNewer || client.state.historyBusy
      || newerHistoryRef.current || AppState.currentState !== "active") return;
    const request = new AbortController();
    newerHistoryRef.current = request;
    setLocalError("");
    void client.newer(request.signal).catch((error) => {
      if (!request.signal.aborted && taskMountedRef.current && client.state.window === window) setLocalError(errorText(error));
    }).finally(() => {
      if (newerHistoryRef.current === request) newerHistoryRef.current = undefined;
    });
  };
  useLayoutEffect(() => {
    const edge = canLoadNewerHistory && state.status === "connected" && state.window?.at(-1)?.eventId;
    focusPage.current = edge ? { edge, load: loadTimelineNewer } : undefined;
  });
  const initialTailAvailable = state.status === "connected" && state.detail !== undefined && state.taskSource?.kind !== "joined" && !useReadingPosition
    && state.window === undefined && !state.historyBusy && !conversationShare.active && partnerIdentity.ready && !partnerIdentity.partner
    && headerRole.role === "ordinary" && headerSourceKey !== undefined && displayRows.length > 0;
  const scrollInitialTimelineTail = useCallback((measured: boolean) => {
    const list = timelineListRef.current;
    if (!initialTailAvailable || initialTimelineTailRef.current !== initialTimelineTail || initialTimelineTail.finished
      || !list || !taskMountedRef.current || AppState.currentState !== "active" || client.taskHeaderSourceKey() !== headerSourceKey
      || client.state.window !== undefined || client.state.historyBusy) return false;
    if (latestSendFollowRef.current !== undefined) { initialTimelineTail.finished = true; return false; }
    if (initialTimelineTail.requested && !measured) return false;
    if (initialTimelineTail.requested) initialTimelineTail.finished = true;
    initialTimelineTail.requested = true;
    const follow = currentTimelineFollow();
    if (follow) follow.initialRequested = true;
    list.scrollToEnd({ animated: false });
    return true;
  }, [currentTimelineFollow, headerSourceKey, initialTailAvailable, initialTimelineTail]);
  useLayoutEffect(() => {
    if (!initialTailAvailable || initialTimelineTail.finished) return;
    const frame = requestAnimationFrame(() => scrollInitialTimelineTail(false));
    return () => cancelAnimationFrame(frame);
  }, [initialTailAvailable, initialTimelineTail, scrollInitialTimelineTail]);
  const observeTimelineScroll = (metrics: NativeScrollEvent): void => {
    const follow = currentTimelineFollow();
    if (!follow || state.historyBusy || client.state.historyBusy || metrics.layoutMeasurement.height <= 0) return;
    const offset = metrics.contentOffset.y, previousOffset = follow.offset;
    const distance = metrics.contentSize.height - offset - metrics.layoutMeasurement.height;
    follow.offset = offset;
    follow.viewportHeight = metrics.layoutMeasurement.height;
    const userScrolling = follow.motion === "dragging" || follow.motion === "momentum";
    const movingEarlier = previousOffset === undefined || offset < previousOffset;
    if (userScrolling) {
      follow.dragStart ??= previousOffset ?? offset;
      if (follow.position !== "earlier" && distance > 16 && offset < follow.dragStart - 16) {
        follow.position = "earlier";
        follow.streamingWhenUnpinned = new Set(visibleTimelineMessages.filter(row => !row.completed).map(row => row.id));
      }
      if (distance <= 1 && (follow.position === "unmeasured" || previousOffset !== undefined && offset > previousOffset)) {
        if (follow.reply && follow.position === "earlier") follow.reply.mode = "bottom";
        follow.position = "latest";
        follow.streamingWhenUnpinned = undefined;
        setNewTimelineMessages(undefined);
      }
    } else if (follow.pendingTailOperation && distance <= 1 && latestSendFollowRef.current === undefined) {
      const lastInput = displayRows.findLast(row => !isWorkGroup(row) && row.kind === "user" && !row.internalInput);
      if (lastInput && !isWorkGroup(lastInput) && lastInput.operationId === follow.pendingTailOperation) {
        follow.position = "latest";
        follow.streamingWhenUnpinned = undefined;
        setNewTimelineMessages(undefined);
      }
      follow.pendingTailOperation = undefined;
    } else if (follow.position === "unmeasured" && follow.motion === "idle" && follow.initialRequested && distance <= 1) {
      follow.position = "latest";
    }
    if (!earlierPagingAvailable || !userScrolling || state.busy || client.state.busy || state.historyEnd || client.state.historyEnd
      || !Number.isFinite(offset) || metrics.contentSize.height <= metrics.layoutMeasurement.height || offset > metrics.layoutMeasurement.height / 2
      || follow.dragStart === undefined || (offset > 1 && (!movingEarlier || offset >= follow.dragStart))) return;
    const before = client.state.before;
    const pageKey = before ? `${before.generation}/${before.sequence}` : "first";
    if (follow.earlierRequested === pageKey) return;
    follow.earlierRequested = pageKey;
    loadTimelineEarlier();
  };
  const confirmShortTimelineTail = (follow: MobileTaskTimelineFollow): void => {
    if (follow.position === "unmeasured" && follow.motion === "idle" && follow.initialRequested
      && follow.measurement && follow.viewportHeight && follow.measurement.height <= follow.viewportHeight) follow.position = "latest";
  };
  const holdLongReply = (follow: MobileTaskTimelineFollow): boolean => {
    const reply = follow.reply;
    if (reply?.mode === "holding") return true;
    const list = timelineListRef.current;
    if (!reply || reply.turn !== tailReply || !reply.grew || reply.mode === "bottom" || !list
      || follow.position !== "latest" || follow.motion === "dragging" || follow.motion === "momentum"
      || !follow.viewportHeight || !follow.measurement || follow.measurement.height <= follow.viewportHeight
      || state.historyBusy || client.state.historyBusy || follow.measurement.older !== state.older || client.state.older !== state.older
      || hasAcceptedFollow || latestSendFollowRef.current !== undefined || !mobileReplyOverflows(reply, follow.viewportHeight)) return false;
    reply.mode = "holding";
    setNewTimelineMessages(follow);
    list.scrollToIndex({ index: reply.turn.index, animated: false, viewPosition: 0, viewOffset: replyTopInset });
    return true;
  };
  const jumpToLatestTimeline = (): void => {
    const follow = currentTimelineFollow(), list = timelineListRef.current;
    if (!follow || !list || (follow.position !== "earlier" && follow.reply?.mode !== "holding")
      || newTimelineMessages !== follow || state.historyBusy || client.state.historyBusy) return;
    if (follow.reply) follow.reply.mode = "bottom";
    interruptFocus();
    retireSendFollowForTimeline();
    follow.position = "latest";
    follow.motion = "idle";
    follow.streamingWhenUnpinned = undefined;
    setNewTimelineMessages(undefined);
    readingMeasurement.current?.abort();
    client.rememberTaskReadingPosition(follow.sourceKey);
    list.scrollToEnd({ animated: false });
  };
  const conversationShareColors = useMemo(() => ({ background: colors.background, surfaceElevated: colors.surface,
    textPrimary: colors.ink, textSecondary: colors.muted, textTertiary: colors.muted }), [colors]);
  useEffect(() => mobileComposerDrafts.subscribeErrors((identity, error) => {
    if (!taskMountedRef.current || mobileComposerDraftIdentityKey(identity) !== draftIdentityKey) return;
    setLocalError(error.message);
  }), [draftIdentityKey]);
  useEffect(() => {
    const ownerChanged = interactionSurfaceOwnerRef.current !== interactionOwnerKey;
    interactionSurfaceOwnerRef.current = interactionOwnerKey;
    if (interactions.length === 0) {
      setSelectedInteractionId(undefined);
      setInteractionVisible(false);
      return;
    }
    setRuntimeControlsVisible(false);
    setContextVisible(false);
    setNativeTreeVisible(false);
    setSessionMentionsVisible(false);
    setWorkspaceMentionsVisible(false);
    setCatalogMentionsVisible(false);
    composerComposingRef.current = false;
    setComposerComposing(false);
    composerFocusedRef.current = false;
    setComposerFocused(false);
    setRuntimeCommandDismissal(undefined);
    setRuntimeCommandDraftLease(undefined);
    setCommandHelpItems(undefined);
    setQuoteSelection(undefined);
    setComposerAtomId(undefined);
    if (ownerChanged) {
      setSelectedInteractionId(interactions[0]!.interactionId);
      setInteractionVisible(true);
      return;
    }
    if (selectedInteractionId !== undefined
      && interactions.some((interaction) => interaction.interactionId === selectedInteractionId)) return;
    setSelectedInteractionId(interactions[0]!.interactionId);
    setInteractionVisible(true);
  }, [interactionIdsKey, interactionOwnerKey, selectedInteractionId]);
  useEffect(() => {
    setCommandHelpItems(undefined);
  }, [appCommandControls?.surfaceOwnerKey]);
  useEffect(() => {
    const next = runtimeControls?.surfaceOwnerKey;
    const changed = runtimeControlsOwnerRef.current !== next;
    runtimeControlsOwnerRef.current = next;
    if (changed || next === undefined) setRuntimeControlsVisible(false);
  }, [runtimeControls?.surfaceOwnerKey]);
  useEffect(() => {
    const next = contextControls?.surfaceOwnerKey;
    const changed = contextOwnerRef.current !== next;
    contextOwnerRef.current = next;
    if (changed || next === undefined) setContextVisible(false);
  }, [contextControls?.surfaceOwnerKey]);
  useEffect(() => {
    const next = nativeTreeControls?.surfaceOwnerKey;
    const changed = nativeTreeOwnerRef.current !== next;
    nativeTreeOwnerRef.current = next;
    if (changed || next === undefined) setNativeTreeVisible(false);
  }, [nativeTreeControls?.surfaceOwnerKey]);
  useEffect(() => {
    const next = sessionMentionControls?.surfaceOwnerKey;
    const changed = sessionMentionOwnerRef.current !== next;
    sessionMentionOwnerRef.current = next;
    if (changed || next === undefined) {
      setSessionMentionsVisible(false);
      setSessionMentionError("");
    }
  }, [sessionMentionControls?.surfaceOwnerKey]);
  useEffect(() => {
    const next = workspaceMentionControls?.surfaceOwnerKey;
    const changed = workspaceMentionOwnerRef.current !== next;
    workspaceMentionOwnerRef.current = next;
    if (changed || next === undefined) setWorkspaceMentionsVisible(false);
  }, [workspaceMentionControls?.surfaceOwnerKey]);
  useEffect(() => {
    const next = catalogMentionControls?.surfaceOwnerKey;
    const changed = catalogMentionOwnerRef.current !== next;
    catalogMentionOwnerRef.current = next;
    if (changed || next === undefined) setCatalogMentionsVisible(false);
  }, [catalogMentionControls?.surfaceOwnerKey]);
  const loadRuntimeCommandCatalog = useCallback(() => {
    const controls = runtimeCommandControlsRef.current;
    runtimeCommandAbortRef.current?.abort();
    runtimeCommandAbortRef.current = undefined;
    const request = runtimeCommandRequestRef.current + 1;
    runtimeCommandRequestRef.current = request;
    if (!controls) {
      setRuntimeCommandLoad({ status: "loading" });
      return;
    }
    const ownerKey = controls.surfaceOwnerKey;
    const cached = runtimeCommandCatalogCache.read(ownerKey);
    const controller = new AbortController();
    runtimeCommandAbortRef.current = controller;
    setRuntimeCommandLoad({
      ownerKey,
      ...(cached === undefined ? {} : { catalog: cached }),
      status: cached === undefined ? "loading" : "refreshing"
    });
    void client.listTaskRuntimeCommands(ownerKey, controller.signal).then((catalog) => {
      if (!taskMountedRef.current || controller.signal.aborted || runtimeCommandRequestRef.current !== request
        || runtimeCommandControlsRef.current?.surfaceOwnerKey !== ownerKey
        || catalog.surfaceOwnerKey !== ownerKey) return;
      runtimeCommandCatalogCache.write(catalog);
      setRuntimeCommandLoad({ ownerKey, catalog, status: "ready" });
    }).catch((failure) => {
      if (!taskMountedRef.current || controller.signal.aborted || runtimeCommandRequestRef.current !== request
        || runtimeCommandControlsRef.current?.surfaceOwnerKey !== ownerKey) return;
      setRuntimeCommandLoad({
        ownerKey,
        ...(cached === undefined ? {} : { catalog: cached }),
        status: "error",
        error: errorText(failure)
      });
    }).finally(() => {
      if (runtimeCommandAbortRef.current === controller) runtimeCommandAbortRef.current = undefined;
    });
  }, []);
  useEffect(() => {
    setRuntimeCommandDismissal(undefined);
    setRuntimeCommandDraftLease(undefined);
    setRuntimeCommandSelectedIndex(0);
    loadRuntimeCommandCatalog();
  }, [loadRuntimeCommandCatalog, runtimeCommandControls?.surfaceOwnerKey, runtimeCommandObservationKey]);
  useEffect(() => {
    const next = attachmentControls?.surfaceOwnerKey;
    const observed = observeMobileAttachmentAuthority(
      attachmentOwnerRef.current,
      next,
      attachmentNativeActivityRef.current
    );
    attachmentOwnerRef.current = observed.surfaceOwnerKey;
    if (observed.retired) {
      attachmentAbortRef.current?.abort();
      attachmentAbortRef.current = undefined;
      attachmentNativeActivityRef.current = false;
      imagePasteLeaseRef.current = undefined;
      setPastedImageCount(0);
      photoLibraryLeaseRef.current = undefined;
      setPhotoLibraryLease(undefined);
      if (imageEditorLeaseRef.current) {
        client.cancelComposerImageEditor(imageEditorLeaseRef.current.session.leaseId);
        imageEditorLeaseRef.current = undefined;
        setImageEditorLease(undefined);
      }
      attachmentGenerationRef.current += 1;
      setAttachmentBusy(false);
    }
  }, [attachmentControls?.surfaceOwnerKey]);
  useEffect(() => {
    const lease = imagePasteLeaseRef.current;
    if (!lease) return;
    const identity = draftIdentityRef.current;
    const scopeMatches = identity !== undefined
      && mobileComposerDraftIdentityKey(identity) === mobileComposerDraftIdentityKey(lease.identity);
    if (scopeMatches && state.status === "connected" && AppState.currentState === "active") return;
    lease.controller.abort();
    if (attachmentAbortRef.current === lease.controller) attachmentAbortRef.current = undefined;
    imagePasteLeaseRef.current = undefined;
    attachmentNativeActivityRef.current = false;
    attachmentGenerationRef.current += 1;
    setPastedImageCount(0);
    setAttachmentBusy(false);
  }, [draftIdentityKey, state.status]);
  useEffect(() => {
    const lease = photoLibraryLeaseRef.current;
    if (!lease) return;
    const scopeKey = draftIdentityKey ?? "";
    if (scopeKey === lease.scopeKey && state.status !== "revoked" && state.status !== "unpaired") return;
    lease.controller.abort();
    attachmentAbortRef.current = undefined;
    attachmentNativeActivityRef.current = false;
    photoLibraryLeaseRef.current = undefined;
    setPhotoLibraryLease(undefined);
    attachmentGenerationRef.current += 1;
    setAttachmentBusy(false);
  }, [draftIdentityKey, state.status]);
  useEffect(() => {
    const lease = imageEditorLeaseRef.current;
    if (!lease) return;
    if (lease.scopeKey === (draftIdentityKey ?? "") && state.status === "connected") return;
    closeImageEditor();
  }, [closeImageEditor, draftIdentityKey, state.status]);
  useEffect(() => {
    const changed = galleryOwnerRef.current !== draftIdentityKey;
    galleryOwnerRef.current = draftIdentityKey;
    if (changed || state.status !== "connected") {
      imageGallery.close();
      setGalleryOpening(false);
    }
  }, [draftIdentityKey, imageGallery.close, state.status]);
  useEffect(() => {
    if (interactionDraftsRef.current.ownerKey !== interactionOwnerKey) {
      interactionDraftsRef.current = { ownerKey: interactionOwnerKey, values: new Map() };
    }
    // Only an adopted task snapshot can establish that a request has ended.
    if (interactionOwnerKey === undefined || !interactionDraftObservationReady) return;
    const previous = interactionDraftsRef.current.values;
    const next = new Map<string, MobileInteractionDraftIdentity>();
    for (const interaction of interactions) {
      const identity = mobileInteractionDraftIdentity(taskDraftProfileId, interaction);
      if (identity) next.set(mobileInteractionDraftIdentityKey(identity), identity);
    }
    interactionDraftsRef.current = { ownerKey: interactionOwnerKey, values: next };
    for (const [key, identity] of previous) {
      if (!next.has(key)) void mobileInteractionDrafts.clear(identity).catch((error) => {
        if (taskMountedRef.current) setLocalError(errorText(error));
      });
    }
  }, [interactionIdsKey, interactionOwnerKey, interactionDraftObservationReady]);
  useEffect(() => {
    const identity = draftIdentity;
    draftIdentityRef.current = identity;
    setComposerManualHeight(null);
    setComposerContentHeight(composerMinimumInputHeight);
    composerComposingRef.current = false;
    setComposerComposing(false);
    composerFocusedRef.current = false;
    setComposerFocused(false);
    setRuntimeCommandDismissal(undefined);
    setRuntimeCommandDraftLease(undefined);
    setSessionMentionsVisible(false);
    setWorkspaceMentionsVisible(false);
    setCatalogMentionsVisible(false);
    if (!identity) {
      imagePasteLeaseRef.current = undefined;
      setPastedImageCount(0);
      setDraft(emptyMobileComposerDraft());
      setComposerSelection({ start: 0, end: 0 });
      setLoadedDraftKey(undefined);
      setDraftReady(true);
      return;
    }
    let current = true;
    const key = mobileComposerDraftIdentityKey(identity);
    const cached = mobileComposerDrafts.readSync(identity);
    const activeQueueEdit = queueEditRef.current;
    const editingCurrentIdentity = activeQueueEdit?.profileId === identity.profileId
      && activeQueueEdit.lease.sessionId === identity.sessionId;
    if (!editingCurrentIdentity) {
      const next = cached ?? emptyMobileComposerDraft();
      setDraft(next);
      setComposerSelection({ start: next.text.length, end: next.text.length });
    }
    setLoadedDraftKey(key);
    setDraftReady(cached !== null);
    void mobileComposerDrafts.read(identity).then((stored) => {
      const latestQueueEdit = queueEditRef.current;
      const stillEditingCurrentIdentity = latestQueueEdit?.profileId === identity.profileId
        && latestQueueEdit.lease.sessionId === identity.sessionId;
      if (!current || !taskMountedRef.current || stillEditingCurrentIdentity
        || draftIdentityRef.current === undefined
        || mobileComposerDraftIdentityKey(draftIdentityRef.current) !== key) return;
      const next = stored ?? emptyMobileComposerDraft();
      setDraft(next);
      setComposerSelection({ start: next.text.length, end: next.text.length });
      setLoadedDraftKey(key);
      setDraftReady(true);
    }).catch((error) => {
      if (!current || !taskMountedRef.current || draftIdentityRef.current === undefined
        || mobileComposerDraftIdentityKey(draftIdentityRef.current) !== key) return;
      setDraftReady(true);
      setLoadedDraftKey(key);
      setLocalError(errorText(error));
    });
    return () => {
      current = false;
      void mobileComposerDrafts.flush(identity).catch(() => undefined);
    };
  }, [draftIdentityKey]);
  useEffect(() => {
    const restored = state.restoredComposerDraft;
    const identity = draftIdentityRef.current;
    if (!restored || !identity || restored.profileId !== identity.profileId || restored.sessionId !== identity.sessionId
      || !taskMountedRef.current || AppState.currentState !== "active" || queueEditRef.current) return;
    const next = mobileComposerDrafts.readSync(identity);
    if (!next) return;
    composerDraftRef.current = next;
    setDraft(next);
    setComposerSelection({ start: next.text.length, end: next.text.length });
    setDraftReady(true);
  }, [state.restoredComposerDraft]);
  const offlineOutputsShell = state.status !== "connected" && partnerOutputsShell?.identity === client.partnerTaskOutputsShellIdentity()
    && partnerOutputsShell?.owner === partnerSettingsOwner ? partnerOutputsShell : undefined;
  const partnerSettingsVisible = partnerSettingsOwner !== undefined
    && (partnerSettingsOwner === partnerConversationTransport?.ownerKey
      || client.partnerProfileContinuationPartner() !== undefined && partnerSettingsOwner === client.partnerProfileTransport()?.ownerKey
      || offlineOutputsShell !== undefined);
  const partnerRead = useMobilePartnerRead(partnerConversationTransport, partnerIdentity, state.window ?? taskTimelineEvents,
    state.owner?.generation ?? 0n,
    visiblePartnerRows.ownerKey === partnerConversationTransport?.ownerKey ? visiblePartnerRows.ids : new Set<string>(),
    state.status === "connected" && !state.busy && !attachmentBusy && !fileShareBusy && !galleryOpening
      && imageGallery.view === undefined && state.timelinePreview === undefined && queueEdit === undefined
      && !conversationShare.busy && !conversationShare.active && !partnerSettingsVisible && partnerGlanceOwner !== partnerConversationTransport?.ownerKey && !drawerOpen && !drawerMounted
      && !messageActionsVisible && !taskActionsVisible && !interactionVisible && !contextVisible
      && !cloneVisible && forkEventId === undefined && rewindEventId === undefined && !nativeTreeVisible
      && !runtimeControlsVisible && !searchVisible && !sessionMentionsVisible && !workspaceMentionsVisible && !catalogMentionsVisible
      && photoLibraryLease === undefined && imageEditorLease === undefined && quoteSelection === undefined
      && commandHelpItems === undefined && !runtimeCommandCommitting
      && (session?.state === SessionState.IDLE || session?.state === SessionState.ERROR));
  const partnerProfileTransport = client.partnerProfileTransport();
  useEffect(() => {
    if (!partnerSettingsEntry || !partnerRead.ready || !partnerRead.partner || !partnerProfileTransport
      || state.activeProfileId !== partnerSettingsEntry.profileId || state.selectedId !== partnerSettingsEntry.sessionId) return;
    if (partnerRead.partner.partnerId !== partnerSettingsEntry.partnerId) {
      setLocalError(mobileMessage(locale, "partnerDirectory.readFailed"));
      onPartnerSettingsEntryConsumed?.(); return;
    }
    setPartnerLearningEntry(undefined);
    setPartnerSettingsOwner(partnerProfileTransport.ownerKey);
    onPartnerSettingsEntryConsumed?.();
  }, [partnerSettingsEntry, partnerRead.ready, partnerRead.partner?.partnerId, partnerProfileTransport?.ownerKey,
    state.activeProfileId, state.selectedId]);
  const partnerWorkingStatus = useMemo(() => {
    const snapshot = state.detail ?? state.owner;
    return !partnerConversationTransport || !partnerRead.ready || !snapshot ? undefined
      : mobilePartnerWorkingStatus(partnerRead.partner, { ownerKey: partnerConversationTransport.ownerKey,
        online: state.status === "connected", snapshot }, taskTimelineEvents);
  }, [partnerConversationTransport?.ownerKey, partnerRead.partner, partnerRead.ready, state.detail, state.owner,
    state.status, taskTimelineEvents]);
  const openRuntimeControls = (): void => {
    if (!partnerRead.ready) return;
    if (partnerRead.partner && partnerProfileTransport) { setPartnerLearningEntry(undefined); setPartnerSettingsOwner(partnerProfileTransport.ownerKey); }
    else if (!partnerRead.partner) setRuntimeControlsVisible(true);
  };
  const openPartnerLearningSettings = (row: TimelineRow, destination: PartnerLearningSettingsDestination): void => {
    const current = client.state;
    if (AppState.currentState !== "active" || state.status !== "connected" || current.status !== "connected"
      || current.activeProfileId !== state.activeProfileId || current.selectedId !== state.selectedId
      || !partnerRead.ready || !partnerRead.partner || !partnerProfileTransport
      || client.partnerProfileTransport()?.ownerKey !== partnerProfileTransport.ownerKey
      || row.kind !== "assistant" || !row.completed || row.assistantBodyPresent !== true || row.partnerPrivateOrigin || !row.learning?.receipts.length) return;
    setPartnerLearningEntry({ owner: partnerProfileTransport.ownerKey, destination, messageId: row.id, completionEventId: row.eventId });
    setPartnerSettingsOwner(partnerProfileTransport.ownerKey);
  };
  const composerOwnerReady = loadedDraftKey === draftIdentityKey && draftReady && partnerRead.ready && !navigationBusy
    && partnerRead.partner?.lifecycle !== "paused" && !partnerSettingsVisible && !searchVisible;
  const richAnswerSourceKey = state.status === "connected" && headerRole.role !== undefined && !workerReadOnly
    && state.window === undefined && composerOwnerReady && !session?.archived && !conversationShare.active ? headerSourceKey : undefined;
  const richAnswerSurface = useMemo(() => richAnswerSourceKey === undefined ? undefined : { sourceKey: richAnswerSourceKey }, [richAnswerSourceKey]);
  const richAnswerSurfaceRef = useRef(richAnswerSurface);
  richAnswerSurfaceRef.current = richAnswerSurface;
  useEffect(() => {
    if (!composerOwnerReady || !focusComposer) return;
    const timer = setTimeout(() => {
      composerInputRef.current?.focus();
      onComposerFocused();
    }, 0);
    return () => clearTimeout(timer);
  }, [composerOwnerReady, draftIdentityKey, focusComposer, onComposerFocused]);
  useEffect(() => {
    if (homeLayout.mode !== "drawer" && drawerMounted) taskHomeNavigator.close();
  }, [drawerMounted, homeLayout.mode, taskHomeNavigator]);
  useEffect(() => {
    if (!messageAction) return;
    const stillCurrent = state.selectedId === messageAction.sessionId
      && state.activeProfileId === messageAction.profileId && client.taskHeaderSourceKey() === messageAction.ownerKey
      && rows.some((row) => row.eventId === messageAction.row.eventId && row.completed);
    if (!stillCurrent) {
      setMessageActionsVisible(false);
      setMessageAction(undefined);
    }
  }, [messageAction, rows, state.selectedId, state.activeProfileId, headerSourceKey]);
  useEffect(() => {
    if (state.status === "connected") return;
    setInteractionVisible(false);
    setRuntimeControlsVisible(false);
    setContextVisible(false);
    setNativeTreeVisible(false);
    setSessionMentionsVisible(false);
    setSessionMentionError("");
    setWorkspaceMentionsVisible(false);
    setCatalogMentionsVisible(false);
    setMessageActionsVisible(false);
    setMessageAction(undefined);
    setQuoteSelection(undefined);
    setComposerAtomId(undefined);
    setCommandHelpItems(undefined);
    setRuntimeCommandDismissal(undefined);
    setRuntimeCommandDraftLease(undefined);
  }, [state.status]);
  useEffect(() => {
    const active = queueEditRef.current;
    if (!active) return;
    const itemStillAccepted = state.detail?.queueItems.some((item) => item.queueItemId === active.lease.queueItemId
      && item.sessionId === active.lease.sessionId && item.state === QueueItemState.ACCEPTED) === true;
    const authorityRetired = state.selectedId !== active.lease.sessionId || state.status !== "connected";
    if (!authorityRetired && itemStillAccepted) return;
    queueEditRef.current = undefined;
    setQueueEdit(undefined);
    if (state.activeProfileId === active.profileId && state.selectedId === active.lease.sessionId) {
      setDraft(active.stashedDraft);
      setComposerSelection({ start: active.stashedDraft.text.length, end: active.stashedDraft.text.length });
    }
    void client.cancelQueueEdit(active.lease).catch((error) => {
      if (taskMountedRef.current) setLocalError(errorText(error));
    });
  }, [state.activeProfileId, state.detail?.queueItems, state.selectedId, state.status]);
  useEffect(() => {
    taskMountedRef.current = true;
    const subscription = client.subscribe(() => taskHomeNavigator.observeScope());
    const lifecycle = AppState.addEventListener("change", (status) => {
      if (status === "active") return;
      newerHistoryRef.current?.abort();
      newerHistoryRef.current = undefined;
      if (initialTimelineTailRef.current) initialTimelineTailRef.current.finished = true;
      latestSendFollowRef.current = undefined;
      latestTimelineFollowRef.current = undefined;
      setTimelineForegroundEpoch((value) => value + 1);
      setNewTimelineMessages(undefined);
      taskHomeNavigator.retire();
      if (drawerMountedRef.current) taskHomeNavigator.close();
    });
    return () => {
      taskMountedRef.current = false;
      readingMeasurement.current?.abort();
      newerHistoryRef.current?.abort();
      newerHistoryRef.current = undefined;
      subscription(); lifecycle.remove(); taskHomeNavigator.retire();
      copyGenerationRef.current += 1;
      runtimeCommandAbortRef.current?.abort();
      runtimeCommandCommitAbortRef.current?.abort();
      runtimeCommandAbortRef.current = undefined;
      runtimeCommandRequestRef.current += 1;
      attachmentAbortRef.current?.abort();
      fileShareAbortRef.current?.abort();
      fileShareAbortRef.current = undefined;
      attachmentNativeActivityRef.current = false;
      imagePasteLeaseRef.current = undefined;
      photoLibraryLeaseRef.current = undefined;
      if (imageEditorLeaseRef.current) {
        client.cancelComposerImageEditor(imageEditorLeaseRef.current.session.leaseId);
        imageEditorLeaseRef.current = undefined;
      }
      queueEditRef.current = undefined;
      client.leaveTask();
    };
  }, []);

  const openMessageActions = (row: TimelineRow): void => {
    if (!state.selectedId || (state.status !== "connected" && state.status !== "offline")
      || (state.status === "connected" && voice.busy)) return;
    const identity = draftIdentityRef.current, active = queueEditRef.current;
    const normalDraft = active?.stashedDraft ?? composerDraftRef.current;
    const ownerKey = client.taskHeaderSourceKey();
    const reference = identity && composerOwnerReady && state.owner && state.detail
      && (ownerKey || state.status === "offline") ? captureMobileMessageReference({ ownerKey: ownerKey ?? blockOwnerKey,
      draftOwnerKey: mobileComposerDraftIdentityKey(identity), sessionId: state.selectedId, row, draft: normalDraft,
      includeBody: state.taskSource?.kind !== "joined" && !workerReadOnly && !partnerIdentity.partner
        && !session?.derivationOrigin?.sideChat && row.automationOrigin === undefined,
      selection: active ? { start: normalDraft.text.length, end: normalDraft.text.length } : composerSelectionRef.current, locale }) : undefined;
    setMessageAction({ sessionId: state.selectedId, row, profileId: state.activeProfileId, ownerKey,
      ...(reference ? { reference, referenceSource: { owner: state.owner, detail: state.detail, taskSource: state.taskSource } } : {}),
      ...(active ? { queueLease: active.lease } : {}) });
    setMessageActionsVisible(true);
  };
  const saveNormalDraft = (value: MobileComposerDraft, identity = draftIdentityRef.current): void => {
    setDraft(value);
    composerDraftRef.current = value;
    const selection = { start: value.text.length, end: value.text.length };
    composerSelectionRef.current = selection;
    setComposerSelection(selection);
    if (identity) saveEditedTaskDraft(identity, value);
  };
  const voice = useMobileVoiceInput({
    transport: voiceTransport,
    handheld: Platform.OS === "android" && voiceSurfaceActive && state.taskSource?.kind !== "joined"
      && ordinaryReadingTask && !drawerMounted && !messageActionsVisible && !taskActionsVisible && !quoteSelection,
    speakerFilter: useTaskSpeakerFilter,
    draftOwnerKey: draftIdentityKey,
    permissionPromptConnection: Platform.OS === "android" && state.taskSource?.kind !== "joined"
      && (state.status === "connected" || state.status === "connecting") ? state.status : undefined,
    enabled: voiceSurfaceActive && !workerReadOnly && composerOwnerReady && !partnerCall?.active && queueEdit === undefined && interactions.length === 0 && !conversationShare.active
      && state.status === "connected" && !state.busy && !composerOperationPending && !attachmentBusy,
    readDraft: () => composerDraftRef.current,
    readSelection: () => composerSelectionRef.current,
    writeDraft: (value, selection, persist) => {
      if (queueEditRef.current) return;
      setDraft(value);
      composerDraftRef.current = value;
      composerSelectionRef.current = selection;
      setComposerSelection(selection);
      const identity = draftIdentityRef.current;
      if (!persist || !identity) return;
      saveEditedTaskDraft(identity, value);
      const identityKey = mobileComposerDraftIdentityKey(identity);
      void mobileComposerDrafts.flush(identity).catch((failure) => {
        if (taskMountedRef.current && draftIdentityRef.current
          && mobileComposerDraftIdentityKey(draftIdentityRef.current) === identityKey) setLocalError(errorText(failure));
      });
    },
    onError: setLocalError,
    locale,
    isComposing: composerComposing,
    requestId: randomUUID
  });
  useMobileVoicePermissionSettings(voice.error, locale);
  const taskShortcuts = useMobileTaskShortcuts({
    client, sessionId: state.selectedId, events: state.window ?? taskTimelineEvents, locale, onError: setLocalError,
    sourceKey: ordinaryReadingTask && !session?.derivationOrigin?.sideChat && state.taskSource?.kind !== "joined" && state.status === "connected" && !session?.archived
      && voiceSurfaceActive && !conversationShare.active && !drawerMounted ? headerSourceKey : undefined,
    disabled: state.busy || voice.busy || attachmentBusy,
    retainMinimized: !conversationShare.active && state.taskSource?.kind !== "joined" && !session?.archived
      && !partnerIdentity.partner && !headerRole.failed && (!headerRole.role || headerRole.role === "ordinary")
  });
  const liveScreenSource = ordinaryReadingTask && voiceSurfaceActive && !conversationShare.active && !drawerMounted
    ? client.taskExtensionLiveScreenSource() : undefined;
  const taskLiveScreens = useMobileExtensionLiveScreens(liveScreenSource);
  const [selectedLiveScreen, setSelectedLiveScreen] = useState<{ readonly source: NonNullable<typeof liveScreenSource>;
    readonly presenting: boolean; readonly screen: import("@joko/contracts").ExtensionLiveScreen }>();
  const keepPresentation = selectedLiveScreen?.presenting && allowScreenPresentation && !conversationShare.active
    && !drawerMounted && !partnerIdentity.partner && !headerRole.failed && (!headerRole.role || headerRole.role === "ordinary")
    && selectedLiveScreen.source.canContinuePresentation();
  const openedLiveScreen = (selectedLiveScreen?.presenting ? keepPresentation : selectedLiveScreen?.source.ownerKey === liveScreenSource?.ownerKey)
    ? selectedLiveScreen : undefined;
  useEffect(() => {
    if (selectedLiveScreen && !openedLiveScreen) {
      setSelectedLiveScreen(previous => previous === selectedLiveScreen ? undefined : previous);
    }
  }, [selectedLiveScreen, openedLiveScreen]);
  const composerEditOwnerReady = composerOwnerReady && queueEdit === undefined
    && !composerOperationPending && !conversationShare.active
    && !voice.busy && !attachmentBusy;
  const composerPasteEditable = composerAvailable && !state.busy && composerEditOwnerReady;
  const retainedComposerEditable = state.status === "connecting" && composerEditOwnerReady && client.canEditRetainedTaskDraft?.() === true;
  composerPasteEditableRef.current = composerPasteEditable;
  const nativeQuoteReady = composerPasteEditable && state.status === "connected"
    && state.taskSource?.kind !== "joined" && headerRole.role === "ordinary" && !partnerIdentity.partner
    && !drawerMounted && interactions.length === 0 && !quoteSelection && mobileNativeMessageSelectionAvailable();
  const nativeQuoteOwner = useMemo(() => nativeQuoteReady && headerSourceKey && draftIdentityKey
    ? { source: headerSourceKey, draft: draftIdentityKey } : undefined, [nativeQuoteReady, headerSourceKey, draftIdentityKey]);
  const nativeQuoteOwnerRef = useRef(nativeQuoteOwner);
  nativeQuoteOwnerRef.current = nativeQuoteOwner;
  const taskStop = state.status === "connected" && state.taskSource?.kind !== "joined" && composerOwnerReady
    && headerRole.role === "ordinary" && partnerIdentity.ready && !partnerIdentity.partner
    && !queueEdit && !conversationShare.active && AppState.currentState === "active"
    ? client.taskStopControl() : undefined;
  const taskStopAuthorityRef = useRef(taskStop?.authorityKey);
  taskStopAuthorityRef.current = taskStop?.authorityKey;
  const stopInSendSlot = taskStop !== undefined && !draft.text.trim() && draft.attachments.length === 0 && !voice.busy;
  const stopAction = taskStop && <Action label={mobileMessage(locale, taskStop.pending && state.busy ? "composer.stopping" : "composer.stop")}
    accessibilityLabel={mobileMessage(locale, "composer.stop")} colors={colors} compact
    disabled={taskStop.pending || state.busy || composerOperationPending || attachmentBusy}
    onPress={() => {
      if (!headerSourceKey || taskStop.pending || client.state.busy) return;
      const current = () => taskMetadataCurrent(headerSourceKey) && taskStopAuthorityRef.current === taskStop.authorityKey;
      if (!current()) return;
      setLocalError("");
      void client.stopTaskTurn(taskStop.authorityKey, current).catch(error => {
        if (current()) setLocalError(errorText(error, locale));
      });
    }} />;
  const conversationShareDisabled = state.status !== "connected" || state.busy || attachmentBusy || voice.busy
    || fileShareBusy || galleryOpening || imageGallery.view !== undefined || state.timelinePreview !== undefined
    || queueEdit !== undefined || conversationShare.busy;
  const messageActionItems = messageAction
    ? buildMobileMessageActions(messageAction.row, {
      canDelete: !workerReadOnly && client.canDeleteMessage(messageAction.row.eventId), locale, copyDisabled: copyBusy,
      canCopyLink: mobileMessageLinkAvailable(state, messageAction.row),
      canAddToComposer: composerOwnerReady && messageAction.reference !== undefined,
      canReplyQuote: composerOwnerReady && partnerIdentity.partner !== undefined && messageAction.reference !== undefined,
      canOpenSideChat: sideChatControls?.canOpen === true && !state.busy && !attachmentBusy && !voice.busy && queueEdit === undefined,
      canFork: !workerReadOnly && !state.busy && !attachmentBusy && !voice.busy && client.taskMessageForkControls(messageAction.row.eventId)?.canFork === true,
      canRewind: !workerReadOnly && !state.busy && !attachmentBusy && !voice.busy && queueEdit === undefined
        && client.taskMessageRewindControls(messageAction.row.eventId)?.canRewind === true,
      shareDisabled: conversationShareDisabled
    }).filter((item) => state.status === "connected" || item.id === "copy-link" || item.id === "copy-text"
      || state.status === "offline" && (item.id === "add-to-composer" || item.id === 'reply'))
    : [];
  const latestConversation = stableTimelineMessages.at(-1);
  const durableAttentionSource = client.viewedTaskAttentionSourceKey?.();
  const legacyView = state.status === "connected" && headerSourceKey !== undefined && headerRole.role === "ordinary"
    && partnerIdentity.ready && !partnerIdentity.partner;
  const canViewAttention = (durableAttentionSource !== undefined || legacyView) && state.selectedId !== undefined && state.window === undefined
    && !drawerOpen && !drawerMounted && !partnerSettingsVisible && !messageActionsVisible && !taskActionsVisible && !contextVisible
    && !conversationShare.active && !searchVisible && !imageGallery.view && !interactionVisible && !runtimeControlsVisible
    && !nativeTreeVisible && AppState.currentState === "active"
    && latestConversation !== undefined && visibleTimelineRows?.has(latestConversation.id);
  const readingView = session && state.activeProfileId && JSON.stringify([state.activeProfileId, state.owner?.server?.serverId,
    state.owner?.generation.toString(), session.sessionId, session.backendId, session.targetId, session.nativeBinding?.runtimeGeneration.toString()]);
  const sourceAttention = state.owner?.sessions.find(item => item.sessionId === state.selectedId)?.attention;
  const manualMark = sourceAttention?.manualUnread && sourceAttention.unread ? sourceAttention.subjectCursor?.opaqueToken : undefined;
  const [readingEntry, setReadingEntry] = useState({ view: readingView, mark: manualMark });
  if (readingEntry.view !== readingView) setReadingEntry({ view: readingView, mark: manualMark });
  const heldUnread = manualMark !== undefined && readingEntry.view === readingView && readingEntry.mark !== manualMark;
  const viewedAttention = canViewAttention && !heldUnread && state.selectedId !== undefined
    ? mobileViewedSessionAttention(state.owner, state.detail, state.selectedId) : undefined;
  const viewedAttentionOwner = viewedAttention === undefined ? undefined : durableAttentionSource ?? client.sessionAttentionOwnerKey();
  const attentionTaskKey = durableAttentionSource ?? headerSourceKey;
  const viewedAttentionKey = viewedAttentionOwner && viewedAttention && attentionTaskKey
    ? JSON.stringify([viewedAttentionOwner, attentionTaskKey, mobileAttentionKey(viewedAttention)]) : undefined;
  const visibleAttentionRef = useRef<{
    readonly key: string;
    readonly owner: string;
    readonly taskKey: string;
    readonly sessionId: string;
    readonly attention: MobileSessionAttention;
    readonly durable: boolean;
  } | undefined>(undefined);
  visibleAttentionRef.current = viewedAttentionKey && viewedAttentionOwner && viewedAttention && attentionTaskKey && state.selectedId
    ? { key: viewedAttentionKey, owner: viewedAttentionOwner, taskKey: attentionTaskKey, sessionId: state.selectedId,
        attention: viewedAttention, durable: durableAttentionSource !== undefined }
    : undefined;
  const confirmedAttentionRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (viewedAttentionKey === undefined || confirmedAttentionRef.current === viewedAttentionKey) return;
    const abort = new AbortController();
    const timer = setTimeout(() => {
      const view = visibleAttentionRef.current;
      if (!view || view.key !== viewedAttentionKey || !taskMountedRef.current || AppState.currentState !== "active") return;
      const request = view.durable
        ? client.recordViewedTaskAttention(view.taskKey, view.sessionId, view.attention, abort.signal)
        : client.acknowledgeSessionAttention(view.owner, view.sessionId, view.attention,
            { kind: "viewed", taskKey: view.taskKey, signal: abort.signal });
      void request.then(confirmed => {
        if (confirmed && !abort.signal.aborted) confirmedAttentionRef.current = view.key;
      }).catch(() => undefined);
    }, 200);
    return () => { clearTimeout(timer); abort.abort(); };
  }, [client, viewedAttentionKey]);
  useMobileScreenshotSelection({ owner: client.conversationShareOwnerKey(), selectionActive: conversationShare.active,
    blocked: conversationShareDisabled || drawerOpen || messageActionsVisible || taskActionsVisible || interactionVisible || contextVisible
      || cloneVisible || forkEventId !== undefined || rewindEventId !== undefined || nativeTreeVisible || runtimeControlsVisible || searchVisible || sessionMentionsVisible || workspaceMentionsVisible || catalogMentionsVisible
      || photoLibraryLease !== undefined || imageEditorLease !== undefined || quoteSelection !== undefined
      || commandHelpItems !== undefined || runtimeCommandCommitting,
    visible: (signal) => {
      const shareable = new Set(rows.filter(mobileMessageShareable).map((row) => row.id));
      return readMobileScreenshotVisibleMessages(timelineViewportRef.current,
        new Map([...screenshotMessageViewsRef.current].filter(([id]) => shareable.has(id))), signal);
    }, enter: conversationShare.enterVisible });
  const runtimeCommandEnabled = composerPasteEditable && composerFocused && interactions.length === 0
    && state.status === "connected" && appCommandControls !== undefined;
  const runtimeCommandActivation = runtimeCommandEnabled
    ? detectMobileRuntimeCommandActivation(draft, composerSelection, composerComposing)
    : undefined;
  const runtimeCommandDismissed = runtimeCommandActivation !== undefined && appCommandControls !== undefined
    && runtimeCommandDismissal?.ownerKey === appCommandControls.surfaceOwnerKey
    && runtimeCommandDismissal.sourceDraft === draft
    && sameComposerSelection(runtimeCommandDismissal.selection, composerSelection)
    && sameRuntimeCommandActivation(runtimeCommandDismissal.activation, runtimeCommandActivation);
  const runtimeCommandPaletteVisible = runtimeCommandActivation !== undefined && appCommandControls !== undefined
    && !runtimeCommandDismissed;
  const runtimeCommandLoadMatches = runtimeCommandControls !== undefined
    && runtimeCommandLoad.ownerKey === runtimeCommandControls.surfaceOwnerKey;
  const runtimeCommandCatalog = runtimeCommandLoadMatches ? runtimeCommandLoad.catalog : undefined;
  const runtimeCommandPaletteStatus: MobileRuntimeCommandPaletteStatus = runtimeCommandControls === undefined
    ? "ready"
    : runtimeCommandLoadMatches ? runtimeCommandLoad.status : "loading";
  const runtimeCommandCandidates = appCommandControls === undefined
    ? []
    : mergeMobileCommandPaletteCandidates(appCommandControls, runtimeCommandCatalog?.items);
  const runtimeCommandResults = runtimeCommandActivation === undefined
    ? { items: [] as readonly MobileCommandPaletteCandidate[], truncated: false }
    : filterMobileCommandPaletteCandidates(runtimeCommandCandidates, runtimeCommandActivation.query);
  const runtimeCommandResultKey = runtimeCommandResults.items.map((item) => item.commandId).join("\u001f");
  useEffect(() => {
    setRuntimeCommandSelectedIndex(0);
  }, [
    runtimeCommandActivation?.caret,
    runtimeCommandActivation?.from,
    runtimeCommandActivation?.query,
    runtimeCommandActivation?.to,
    appCommandControls?.surfaceOwnerKey,
    runtimeCommandResultKey
  ]);
  useEffect(() => {
    let active = true;
    setRuntimeCommandDraftLease(undefined);
    const activation = runtimeCommandActivation;
    const controls = appCommandControls;
    const catalog = runtimeCommandCatalog;
    const identity = draftIdentity;
    if (!runtimeCommandPaletteVisible || !activation || !controls || !identity
      || runtimeCommandCommittingRef.current) return;
    const sourceDraft = draft;
    const selection = { ...composerSelection };
    const identityKey = mobileComposerDraftIdentityKey(identity);
    void mobileComposerDrafts.readSnapshot(identity).then((snapshot) => {
      const currentActivation = detectMobileRuntimeCommandActivation(
        composerDraftRef.current,
        composerSelectionRef.current,
        composerComposingRef.current
      );
      if (!active || !taskMountedRef.current || snapshot.draft === undefined
        || !mobileComposerDraftsEqual(snapshot.draft, sourceDraft)
        || composerDraftRef.current !== sourceDraft
        || !sameComposerSelection(composerSelectionRef.current, selection)
        || !sameRuntimeCommandActivation(currentActivation, activation)
        || draftIdentityRef.current === undefined
        || mobileComposerDraftIdentityKey(draftIdentityRef.current) !== identityKey
        || client.taskAppCommandControls()?.surfaceOwnerKey !== controls.surfaceOwnerKey
        || runtimeCommandPaletteRef.current.runtimeCatalog !== catalog) return;
      setRuntimeCommandDraftLease({
        ownerKey: controls.surfaceOwnerKey,
        draftIdentityKey: identityKey,
        revision: snapshot.revision,
        sourceDraft,
        selection,
        activation,
        ...(catalog === undefined ? {} : { runtimeCatalog: catalog })
      });
    }).catch((failure) => {
      if (active && taskMountedRef.current) setLocalError(errorText(failure));
    });
    return () => { active = false; };
  }, [
    composerSelection.end,
    composerSelection.start,
    draft,
    draftIdentityKey,
    runtimeCommandActivation?.caret,
    runtimeCommandActivation?.from,
    runtimeCommandActivation?.query,
    runtimeCommandActivation?.to,
    runtimeCommandCatalog,
    appCommandControls?.surfaceOwnerKey,
    runtimeCommandPaletteVisible
  ]);
  const selectedRuntimeCommandIndex = runtimeCommandResults.items.length === 0 ? 0
    : Math.min(runtimeCommandSelectedIndex, runtimeCommandResults.items.length - 1);
  const currentRuntimeCommandDraftLease = runtimeCommandDraftLease
    && appCommandControls && runtimeCommandActivation
    && runtimeCommandDraftLease.ownerKey === appCommandControls.surfaceOwnerKey
    && runtimeCommandDraftLease.sourceDraft === draft
    && runtimeCommandDraftLease.runtimeCatalog === runtimeCommandCatalog
    && sameComposerSelection(runtimeCommandDraftLease.selection, composerSelection)
    && sameRuntimeCommandActivation(runtimeCommandDraftLease.activation, runtimeCommandActivation)
    ? runtimeCommandDraftLease : undefined;
  runtimeCommandPaletteRef.current = {
    visible: runtimeCommandPaletteVisible,
    ...(appCommandControls === undefined ? {} : { ownerKey: appCommandControls.surfaceOwnerKey }),
    ...(runtimeCommandActivation === undefined ? {} : { activation: runtimeCommandActivation }),
    ...(runtimeCommandCatalog === undefined ? {} : { runtimeCatalog: runtimeCommandCatalog }),
    items: runtimeCommandResults.items,
    selectedIndex: selectedRuntimeCommandIndex,
    status: runtimeCommandPaletteStatus,
    ...(currentRuntimeCommandDraftLease === undefined ? {} : { draftLease: currentRuntimeCommandDraftLease })
  };
  const dismissRuntimeCommandPalette = useCallback(() => {
    runtimeCommandCommitAbortRef.current?.abort();
    const palette = runtimeCommandPaletteRef.current;
    if (!palette.visible || !palette.ownerKey || !palette.activation) return;
    setRuntimeCommandDismissal({
      ownerKey: palette.ownerKey,
      sourceDraft: composerDraftRef.current,
      selection: { ...composerSelectionRef.current },
      activation: palette.activation
    });
    setRuntimeCommandDraftLease(undefined);
  }, []);
  const commitRuntimeCommand = useCallback(async (candidate: MobileCommandPaletteCandidate): Promise<void> => {
    const palette = runtimeCommandPaletteRef.current;
    const lease = palette.draftLease;
    const identity = draftIdentityRef.current;
    if (runtimeCommandCommittingRef.current || !palette.visible
      || !lease || !identity || palette.runtimeCatalog !== lease.runtimeCatalog
      || palette.ownerKey !== lease.ownerKey || mobileComposerDraftIdentityKey(identity) !== lease.draftIdentityKey) return;
    runtimeCommandCommittingRef.current = true;
    const request = new AbortController();
    runtimeCommandCommitAbortRef.current = request;
    setRuntimeCommandCommitting(true);
    setLocalError("");
    try {
      const controls = client.taskAppCommandControls();
      const currentActivation = detectMobileRuntimeCommandActivation(
        composerDraftRef.current,
        composerSelectionRef.current,
        composerComposingRef.current
      );
      if (!controls || controls.surfaceOwnerKey !== lease.ownerKey
        || composerDraftRef.current !== lease.sourceDraft
        || !sameComposerSelection(composerSelectionRef.current, lease.selection)
        || !sameRuntimeCommandActivation(currentActivation, lease.activation)) {
        throw new Error(mobileMessage(locale, "task.error.commandOwnerChanged"));
      }
      const exact = isMobileAppCommandCandidate(candidate)
        ? assertMobileAppCommandCandidate(controls, candidate)
        : assertMobileRuntimeCommandCandidate(
            palette.status === "ready" ? client.taskRuntimeCommandControls() : undefined,
            palette.status === "ready" ? lease.runtimeCatalog : undefined,
            candidate
          );
      const resource = !isMobileAppCommandCandidate(exact) && exact.inputMode === RuntimeCommandInputMode.RESOURCE_MENTION
        ? await client.resolveTaskRuntimeCommandResource(
            palette.runtimeCatalog!.surfaceOwnerKey, palette.runtimeCatalog!, exact, request.signal
          )
        : undefined;
      request.signal.throwIfAborted();
      const after = client.taskAppCommandControls();
      if (!taskMountedRef.current || AppState.currentState !== "active" || !composerFocusedRef.current
        || composerComposingRef.current || after?.surfaceOwnerKey !== lease.ownerKey
        || draftIdentityRef.current === undefined
        || mobileComposerDraftIdentityKey(draftIdentityRef.current) !== lease.draftIdentityKey
        || composerDraftRef.current !== lease.sourceDraft
        || !sameComposerSelection(composerSelectionRef.current, lease.selection)
        || runtimeCommandPaletteRef.current.runtimeCatalog !== lease.runtimeCatalog
        || !sameRuntimeCommandActivation(detectMobileRuntimeCommandActivation(
          composerDraftRef.current, composerSelectionRef.current, composerComposingRef.current
        ), lease.activation)) {
        throw new Error(mobileMessage(locale, "task.error.commandOwnerChanged"));
      }
      const result = resource && !isMobileAppCommandCandidate(exact)
        ? replaceMobileRuntimeResourceCommandRun(lease.sourceDraft, lease.activation, exact, resource, randomUUID())
        : replaceMobileRuntimeCommandRun(lease.sourceDraft, lease.activation, exact);
      if (!mobileComposerDrafts.saveIfRevision(identity, result.draft, lease.revision, client.pairedTaskDraftReplayOwner?.(identity))) {
        throw new Error(mobileMessage(locale, "task.error.commandInsertChanged"));
      }
      composerDraftRef.current = result.draft;
      composerSelectionRef.current = result.selection;
      setDraft(result.draft);
      setComposerSelection(result.selection);
      setRuntimeCommandDraftLease(undefined);
      setRuntimeCommandDismissal(undefined);
      setRuntimeCommandSelectedIndex(0);
      try {
        await mobileComposerDrafts.flush(identity);
      } catch (failure) {
        if (taskMountedRef.current && draftIdentityRef.current
          && mobileComposerDraftIdentityKey(draftIdentityRef.current) === lease.draftIdentityKey) {
          setLocalError(errorText(failure));
        }
      }
      if (taskMountedRef.current && draftIdentityRef.current
        && mobileComposerDraftIdentityKey(draftIdentityRef.current) === lease.draftIdentityKey
        && mobileComposerDraftsEqual(composerDraftRef.current, result.draft)) {
        setTimeout(() => {
          if (!taskMountedRef.current || AppState.currentState !== "active" || draftIdentityRef.current === undefined
            || mobileComposerDraftIdentityKey(draftIdentityRef.current) !== lease.draftIdentityKey
            || !mobileComposerDraftsEqual(composerDraftRef.current, result.draft)) return;
          composerInputRef.current?.focus();
        }, 0);
      }
    } catch (failure) {
      if (taskMountedRef.current && !request.signal.aborted && draftIdentityRef.current
        && mobileComposerDraftIdentityKey(draftIdentityRef.current) === lease.draftIdentityKey
        && client.taskAppCommandControls()?.surfaceOwnerKey === lease.ownerKey) {
        const retained = mobileComposerDrafts.readSync(identity);
        if (retained && !mobileComposerDraftsEqual(retained, composerDraftRef.current)) {
          composerDraftRef.current = retained;
          setDraft(retained);
          const selection = boundedComposerSelection(composerSelectionRef.current, retained.text.length);
          composerSelectionRef.current = selection;
          setComposerSelection(selection);
        }
        setRuntimeCommandDraftLease(undefined);
        setLocalError(errorText(failure));
      }
    } finally {
      if (runtimeCommandCommitAbortRef.current === request) runtimeCommandCommitAbortRef.current = undefined;
      runtimeCommandCommittingRef.current = false;
      if (taskMountedRef.current) setRuntimeCommandCommitting(false);
    }
  }, []);
  const handleRuntimeCommandPaletteKey = useCallback((key: MobileComposerCommandPaletteKey) => {
    const palette = runtimeCommandPaletteRef.current;
    if (!palette.visible) return;
    const selected = palette.items[Math.max(0, Math.min(palette.selectedIndex, palette.items.length - 1))];
    const decision = resolveMobileRuntimeCommandPaletteKey(
      key,
      palette.items,
      palette.selectedIndex,
      palette.draftLease !== undefined && selected !== undefined
        && (isMobileAppCommandCandidate(selected) || palette.status === "ready")
    );
    if (decision.kind === "dismiss") {
      dismissRuntimeCommandPalette();
      return;
    }
    if (decision.kind === "move") {
      setRuntimeCommandSelectedIndex(decision.selectedIndex);
      return;
    }
    if (decision.kind === "commit") void commitRuntimeCommand(decision.candidate);
  }, [commitRuntimeCommand, dismissRuntimeCommandPalette]);
  useEffect(() => {
    if (!runtimeCommandPaletteVisible) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      dismissRuntimeCommandPalette();
      return true;
    });
    return () => subscription.remove();
  }, [dismissRuntimeCommandPalette, runtimeCommandPaletteVisible]);
  const openTimelineImage = (row: TimelineRow, image: MobileImageGalleryPageSummary): void => {
    if (galleryOpening || imageGallery.view || !client.timelineImagePreviewOwnerKey() || state.busy
      || attachmentBusy || voice.busy || !row.completed) return;
    setGalleryOpening(true);
    setComposerNotice("");
    setLocalError("");
    void imageGallery.open((signal) => client.openTimelineImageGallery(image.sourceEventId ?? row.eventId, image.pageId, signal))
      .catch((error) => {
        if (taskMountedRef.current) setLocalError(errorText(error));
      }).finally(() => {
        if (taskMountedRef.current) setGalleryOpening(false);
      });
  };
  const openMessageImageGallery = (begin: (signal: AbortSignal) => Promise<MobileImageGalleryDescriptor>): void => {
    if (galleryOpening || imageGallery.view || state.status !== "connected" || state.busy
      || attachmentBusy || voice.busy || fileShareBusy || conversationShare.active) return;
    setGalleryOpening(true); setLocalError(""); setComposerNotice("");
    void imageGallery.open(begin).catch((error) => {
      if (taskMountedRef.current) setLocalError(errorText(error));
    }).finally(() => { if (taskMountedRef.current) setGalleryOpening(false); });
  };
  const openMarkdownImage = (leaseId: string, key: string): void => {
    openMessageImageGallery(signal => client.openMarkdownImageGallery(leaseId, key, signal));
  };
  const markdownPathAbortRef = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => { markdownPathAbortRef.current?.abort(); }, []);
  const openMessageMarkdownPath = (open: (signal: AbortSignal) => Promise<MobileFilesComposerSource | undefined>): void => {
    if (markdownPathAbortRef.current || galleryOpening || imageGallery.view || state.timelinePreview
      || state.status !== "connected" || state.busy || attachmentBusy || voice.busy || fileShareBusy || conversationShare.active) return;
    const controller = new AbortController(); markdownPathAbortRef.current = controller;
    setGalleryOpening(true); setLocalError(""); setComposerNotice("");
    void open(controller.signal).then((source) => {
      if (taskMountedRef.current && !controller.signal.aborted) onFiles(source);
    }).catch((error) => {
      if (taskMountedRef.current) setLocalError(errorText(error));
    }).finally(() => {
      if (markdownPathAbortRef.current === controller) markdownPathAbortRef.current = undefined;
      if (taskMountedRef.current) setGalleryOpening(false);
    });
  };
  const openMarkdownPath = (leaseId: string, key: string): void => {
    openMessageMarkdownPath(signal => client.openMarkdownPath(leaseId, key, signal));
  };
  const retryMarkdownPath = (messageId: string, text: string, key: string): void => {
    openMessageMarkdownPath(signal => client.openUnresolvedMarkdownPath(messageId, text, key, signal));
  };
  const questionReferenceAbortRef = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => { questionReferenceAbortRef.current?.abort(); questionReferenceAbortRef.current = undefined; },
    [interactionVisible, activeInteractionId, taskDraftProfileId, state.status]);
  const openQuestionReference = (interactionId: string, href: string): void => {
    if (!interactionVisible || interactionId !== activeInteractionId || state.status !== "connected" || questionReferenceAbortRef.current) return;
    const request = new AbortController(); questionReferenceAbortRef.current = request;
    let timedOut = false;
    const deadline = setTimeout(() => { timedOut = true; request.abort(); }, 15_000);
    void client.openQuestionReference(interactionId, href, request.signal).then(async result => {
      if (request.signal.aborted || !taskMountedRef.current) return;
      if (result.kind === "external") await Linking.openURL(result.url);
      else { setInteractionVisible(false); onFiles(result.source); }
    }).catch(error => {
      if (questionReferenceAbortRef.current === request && taskMountedRef.current && (!request.signal.aborted || timedOut)) {
        setLocalError(timedOut ? locale === "zh-CN" ? "打开引用超时，请重试。" : "Opening the reference timed out. Try again." : errorText(error));
      }
    }).finally(() => {
      clearTimeout(deadline); if (questionReferenceAbortRef.current === request) questionReferenceAbortRef.current = undefined;
    });
  };
  const openTimelineArtifact = (artifact: MobileTimelineArtifact): void => {
    if (!artifact.previewKind) return;
    if (state.timelinePreview || galleryOpening || imageGallery.view || state.status !== "connected"
      || state.busy || attachmentBusy || voice.busy || fileShareBusy) return;
    setComposerNotice("");
    setLocalError("");
    setTimelinePreviewSource(artifact);
    void client.previewTimelineArtifact(artifact).catch((error) => {
      if (taskMountedRef.current) {
        setTimelinePreviewSource(undefined);
        setLocalError(errorText(error));
      }
    });
  };
  const shareTimelineArtifact = (artifact: MobileTimelineArtifact): void => {
    if (fileShareAbortRef.current || state.status !== "connected" || state.busy
      || attachmentBusy || voice.busy || galleryOpening || imageGallery.view) return;
    const controller = new AbortController();
    fileShareAbortRef.current = controller;
    setFileShareBusy(true);
    setFileShareProgress(undefined);
    setComposerNotice("");
    setLocalError("");
    void client.shareTimelineArtifact(artifact, (progress) => {
      if (taskMountedRef.current && fileShareAbortRef.current === controller) setFileShareProgress(progress);
    }, controller.signal).then(() => {
      if (taskMountedRef.current && fileShareAbortRef.current === controller) {
        setComposerNotice(mobileMessage(locale, "task.shareCompleted"));
      }
    }).catch((error) => {
      if (!controller.signal.aborted && taskMountedRef.current && fileShareAbortRef.current === controller) {
        setLocalError(errorText(error));
      }
    }).finally(() => {
      if (fileShareAbortRef.current === controller) fileShareAbortRef.current = undefined;
      if (taskMountedRef.current) {
        setFileShareBusy(false);
        setFileShareProgress(undefined);
      }
    });
  };
  useEffect(() => {
    if (!voice.busy) return;
    setRuntimeControlsVisible(false);
    setContextVisible(false);
    setNativeTreeVisible(false);
    setSessionMentionsVisible(false);
    setWorkspaceMentionsVisible(false);
    setCatalogMentionsVisible(false);
    setSessionMentionError("");
  }, [voice.busy]);
  const addAttachments = async (source: "picker" | "camera" | "photos"): Promise<void> => {
    const controls = attachmentControls;
    const identity = draftIdentityRef.current;
    if (!controls || !identity || controls.profileId !== identity.profileId
      || attachmentOwnerRef.current !== controls.surfaceOwnerKey || !composerOwnerReady
      || queueEditRef.current || state.busy || attachmentNativeActivityRef.current) {
      const sourceName = mobileMessage(locale, source === "camera" ? "attachments.source.camera"
        : source === "photos" ? "attachments.source.photos" : "attachments.source.filePicker");
      setLocalError(mobileMessage(locale, "task.error.attachmentReopenTask", { source: sourceName }));
      return;
    }
    const identityKey = mobileComposerDraftIdentityKey(identity);
    const generation = ++attachmentGenerationRef.current;
    const controller = new AbortController();
    attachmentAbortRef.current = controller;
    attachmentNativeActivityRef.current = true;
    setRuntimeControlsVisible(false);
    setAttachmentBusy(true);
    setLocalError("");
    let staged: readonly MobileComposerAttachment[] = [];
    try {
      staged = source === "camera"
        ? await mobileAttachmentCamera.captureAndStage(
            identity.profileId,
            composerDraftRef.current.attachments,
            controls.policy,
            randomUUID,
            controller.signal
          )
        : source === "photos"
          ? await mobilePhotoLibrary.pickSystemAndStage(
              identity.profileId,
              composerDraftRef.current.attachments,
              controls.policy,
              randomUUID,
              controller.signal
            )
          : await mobileAttachmentFiles.pickAndStage(
            identity.profileId,
            composerDraftRef.current.attachments,
            controls.policy,
            randomUUID,
            controller.signal
          );
      if (staged.length === 0) return;
      const latest = await waitForMobileAttachmentAuthority(
        { profileId: identity.profileId, surfaceOwnerKey: controls.surfaceOwnerKey },
        () => client.taskAttachmentControls(true),
        (listener) => client.subscribe(() => listener()),
        {
          signal: controller.signal,
          retired: () => {
            const currentIdentity = draftIdentityRef.current;
            const current = client.state;
            return !currentIdentity || mobileComposerDraftIdentityKey(currentIdentity) !== identityKey
              || current.activeProfileId !== identity.profileId || current.selectedId !== identity.sessionId
              || current.status === "revoked" || current.status === "unpaired"
              || AppState.currentState === "active" && current.status === "connected"
                && client.taskAttachmentControls(true) === undefined;
          }
        }
      );
      const latestIdentity = draftIdentityRef.current;
      if (!taskMountedRef.current || attachmentGenerationRef.current !== generation
        || !latestIdentity || mobileComposerDraftIdentityKey(latestIdentity) !== identityKey
        || latest.profileId !== identity.profileId || latest.surfaceOwnerKey !== controls.surfaceOwnerKey
        || attachmentOwnerRef.current !== controls.surfaceOwnerKey || queueEditRef.current) {
        throw new Error(mobileMessage(locale, "task.error.selectedMediaChanged"));
      }
      const next = {
        ...composerDraftRef.current,
        attachments: appendMobileComposerAttachments(
          composerDraftRef.current.attachments,
          staged,
          latest.policy
        )
      };
      saveNormalDraft(next, identity);
      staged = [];
      await mobileComposerDrafts.flush(identity);
    } catch (error) {
      await Promise.all(staged.map((attachment) => mobileAttachmentFiles.remove(identity.profileId, attachment)
        .catch(() => undefined)));
      if (taskMountedRef.current && attachmentGenerationRef.current === generation) setLocalError(errorText(error));
    } finally {
      if (attachmentAbortRef.current === controller) {
        attachmentAbortRef.current = undefined;
        attachmentNativeActivityRef.current = false;
        if (taskMountedRef.current && attachmentGenerationRef.current === generation) setAttachmentBusy(false);
      }
    }
  };
  const openPhotoLibrary = (): void => {
    if (!canBrowseMobilePhotoLibraryDirectly(Platform.OS)) {
      void addAttachments("photos");
      return;
    }
    const controls = attachmentControls;
    const identity = draftIdentityRef.current;
    if (!controls || !identity || controls.profileId !== identity.profileId
      || attachmentOwnerRef.current !== controls.surfaceOwnerKey || !composerOwnerReady
      || queueEditRef.current || state.busy || attachmentNativeActivityRef.current
      || !mobilePhotoLibrarySupported(controls.policy)) {
      setLocalError(mobileMessage(locale, "task.error.photoLibraryTask"));
      return;
    }
    const generation = ++attachmentGenerationRef.current;
    const controller = new AbortController();
    const lease: MobilePhotoLibraryLease = {
      controls,
      scopeKey: mobileComposerDraftIdentityKey(identity),
      generation,
      controller
    };
    attachmentAbortRef.current = controller;
    attachmentNativeActivityRef.current = true;
    photoLibraryLeaseRef.current = lease;
    setRuntimeControlsVisible(false);
    setContextVisible(false);
    setNativeTreeVisible(false);
    setSessionMentionsVisible(false);
    setWorkspaceMentionsVisible(false);
    setCatalogMentionsVisible(false);
    setAttachmentBusy(true);
    setLocalError("");
    setPhotoLibraryLease(lease);
  };
  const closePhotoLibrary = (): void => {
    const lease = photoLibraryLeaseRef.current;
    if (!lease) return;
    lease.controller.abort();
    if (attachmentAbortRef.current === lease.controller) attachmentAbortRef.current = undefined;
    attachmentNativeActivityRef.current = false;
    photoLibraryLeaseRef.current = undefined;
    setPhotoLibraryLease(undefined);
    attachmentGenerationRef.current += 1;
    attachmentOwnerRef.current = client.taskAttachmentControls(true)?.surfaceOwnerKey;
    setAttachmentBusy(false);
  };
  const addPhotoLibraryAssets = async (assets: readonly MobilePhotoLibraryAsset[]): Promise<void> => {
    const lease = photoLibraryLeaseRef.current;
    const identity = draftIdentityRef.current;
    if (!lease || !identity || lease.controls.profileId !== identity.profileId
      || lease.scopeKey !== mobileComposerDraftIdentityKey(identity)
      || attachmentGenerationRef.current !== lease.generation || queueEditRef.current) {
      throw new Error(mobileMessage(locale, "task.error.photoLibraryTask"));
    }
    let staged: readonly MobileComposerAttachment[] = [];
    try {
      staged = await mobilePhotoLibrary.stageSelectedAssets(
        identity.profileId,
        composerDraftRef.current.attachments,
        lease.controls.policy,
        assets,
        randomUUID,
        lease.controller.signal
      );
      const latest = await waitForMobileAttachmentAuthority(
        { profileId: identity.profileId, surfaceOwnerKey: lease.controls.surfaceOwnerKey },
        () => client.taskAttachmentControls(true),
        (listener) => client.subscribe(() => listener()),
        {
          signal: lease.controller.signal,
          retired: () => {
            const currentIdentity = draftIdentityRef.current;
            const current = client.state;
            return !currentIdentity || mobileComposerDraftIdentityKey(currentIdentity) !== lease.scopeKey
              || current.activeProfileId !== identity.profileId || current.selectedId !== identity.sessionId
              || current.status === "revoked" || current.status === "unpaired"
              || AppState.currentState === "active" && current.status === "connected"
                && client.taskAttachmentControls(true) === undefined;
          }
        }
      );
      const latestIdentity = draftIdentityRef.current;
      if (!taskMountedRef.current || photoLibraryLeaseRef.current !== lease
        || attachmentGenerationRef.current !== lease.generation
        || !latestIdentity || mobileComposerDraftIdentityKey(latestIdentity) !== lease.scopeKey
        || latest.profileId !== identity.profileId
        || latest.surfaceOwnerKey !== lease.controls.surfaceOwnerKey
        || attachmentOwnerRef.current !== lease.controls.surfaceOwnerKey || queueEditRef.current) {
        throw new Error(mobileMessage(locale, "task.error.selectedPhotosChanged"));
      }
      const next = {
        ...composerDraftRef.current,
        attachments: appendMobileComposerAttachments(
          composerDraftRef.current.attachments,
          staged,
          latest.policy
        )
      };
      saveNormalDraft(next, identity);
      staged = [];
      await mobileComposerDrafts.flush(identity);
    } catch (failure) {
      await Promise.all(staged.map((attachment) => mobileAttachmentFiles.remove(identity.profileId, attachment)
        .catch(() => undefined)));
      throw failure instanceof Error ? failure : new Error(errorText(failure));
    }
  };
  const removeAttachment = async (attachmentId: string): Promise<void> => {
    const identity = draftIdentityRef.current;
    if (!identity || !composerOwnerReady || queueEditRef.current || state.busy || attachmentBusy) return;
    const generation = ++attachmentGenerationRef.current;
    setAttachmentBusy(true);
    try {
      const result = removeMobileComposerAttachment(composerDraftRef.current.attachments, attachmentId);
      saveNormalDraft({ ...composerDraftRef.current, attachments: result.attachments }, identity);
      await mobileComposerDrafts.flush(identity);
      if (mobileComposerDrafts.readSync(identity)?.attachments.some(
        (attachment) => attachment.attachmentId === attachmentId
      )) {
        throw new Error(mobileMessage(locale, "task.error.attachmentRemovalTask"));
      }
      await mobileAttachmentFiles.remove(identity.profileId, result.removed);
    } catch (error) {
      if (taskMountedRef.current && attachmentGenerationRef.current === generation) setLocalError(errorText(error));
    } finally {
      if (taskMountedRef.current && attachmentGenerationRef.current === generation) setAttachmentBusy(false);
    }
  };
  const [pairedNotice, setPairedNotice] = useState<DraftNotice>();
  const pairedLabels = draftLabels(locale);
  const partnerDraftReady = partnerIdentity.ready && partnerIdentity.partner !== undefined
    && partnerIdentity.partner.lifecycle === "active" && !workerReadOnly;
  const pairedReady = session?.composerDraftSync === true && state.taskSource?.kind !== "joined"
    && (ordinaryReadingTask || partnerDraftReady)
    && composerOwnerReady && state.status === "connected" && !state.busy && !queueEdit && !voice.busy && !attachmentBusy
    && !composerComposing && !imageEditorLease && !photoLibraryLease && !state.window;
  useLayoutEffect(() => {
    setPairedNotice(undefined);
    const identity = draftIdentity, key = headerSourceKey, authority = attachmentControls?.surfaceOwnerKey;
    if (!pairedReady || !identity || !key) return;
    const current = () => taskMountedRef.current && AppState.currentState === "active" && client.taskHeaderSourceKey() === key
      && client.state.status === "connected" && !client.state.busy && !queueEditRef.current && !composerComposingRef.current
      && !attachmentNativeActivityRef.current && composerDraftRef.current === draft
      && attachmentOwnerRef.current === authority && !imageEditorLeaseRef.current && !photoLibraryLeaseRef.current;
    const local = async () => {
      await mobileComposerDrafts.flush(identity);
      const snapshot = await mobileComposerDrafts.readSnapshot(identity);
      if (!current() || !mobileComposerDraftsEqual(snapshot.draft ?? emptyMobileComposerDraft(), draft)) throw new Error("The local editor changed.");
      return snapshot;
    };
    return followPairedDraft({
      sessionId: identity.sessionId, current, notify: setPairedNotice, digest: bytes => pairedHex(pairedSha256(bytes)),
      open: async signal => {
        await waitForMobileDraftInstall(identity);
        if (signal.aborted || !current()) return;
        const port = client.openPairedDraft(identity.sessionId, key, signal);
        const replayOwner = client.pairedTaskDraftReplayOwner?.(identity);
        return port && { ...port, checkpoint: (next?: import("@joko/connection-transport").DraftCheckpoint) =>
          mobileComposerDrafts.pairedDraftCheckpoint(identity, next, replayOwner, () => client.taskHeaderSourceKey() === key) };
      },
      encode: async signal => { await local(); return encodeMobileDraft(draft, identity.profileId, mobileAttachmentFiles, signal); },
      install: async (body, signal, acknowledge) => {
        const snap = await local();
        const staged = await decodeMobileDraft(body, identity.profileId, mobileAttachmentFiles, client.taskAttachmentControls(true)?.policy, randomUUID, signal);
        let adopted = false;
        try {
          adopted = !signal.aborted && current() && mobileComposerDrafts.saveIfRevision(identity, staged.draft, snap.revision);
          if (!adopted) return false;
        } finally { if (!adopted) await staged.discard(); }
        composerDraftRef.current = staged.draft;
        setDraft(staged.draft);
        composerSelectionRef.current = { start: staged.draft.text.length, end: staged.draft.text.length };
        setComposerSelection(composerSelectionRef.current);
        return finishMobileDraftInstall(identity, mobileComposerDrafts.flush(identity), acknowledge,
          mobileAttachmentFiles, draft.attachments, () => mobileComposerDrafts.readSync(identity));
      }
    });
  }, [pairedReady, draftIdentityKey, headerSourceKey, attachmentControls?.surfaceOwnerKey, draft, client]);

  const openImageEditor = async (attachmentId: string): Promise<void> => {
    const identity = draftIdentityRef.current;
    const attachment = composerDraftRef.current.attachments.find((candidate) => candidate.attachmentId === attachmentId);
    if (!identity || attachment?.kind !== "image" || !composerOwnerReady || queueEditRef.current
      || state.busy || voice.busy || attachmentNativeActivityRef.current || imageEditorLeaseRef.current) return;
    const scopeKey = mobileComposerDraftIdentityKey(identity);
    const generation = ++attachmentGenerationRef.current;
    const controller = new AbortController();
    attachmentAbortRef.current = controller;
    attachmentNativeActivityRef.current = true;
    setRuntimeControlsVisible(false);
    setContextVisible(false);
    setNativeTreeVisible(false);
    setSessionMentionsVisible(false);
    setWorkspaceMentionsVisible(false);
    setCatalogMentionsVisible(false);
    setAttachmentBusy(true);
    setLocalError("");
    let opened = false;
    try {
      const editor = await client.openComposerImageEditor({ surface: "task", attachmentId }, controller.signal);
      const currentIdentity = draftIdentityRef.current;
      if (!taskMountedRef.current || attachmentGenerationRef.current !== generation || !currentIdentity
        || mobileComposerDraftIdentityKey(currentIdentity) !== scopeKey) {
        client.cancelComposerImageEditor(editor.leaseId);
        return;
      }
      const lease = { session: editor, scopeKey };
      attachmentNativeActivityRef.current = false;
      imageEditorLeaseRef.current = lease;
      setImageEditorLease(lease);
      opened = true;
    } catch (failure) {
      if (!controller.signal.aborted && taskMountedRef.current && attachmentGenerationRef.current === generation) {
        setLocalError(errorText(failure));
      }
    } finally {
      if (attachmentAbortRef.current === controller) attachmentAbortRef.current = undefined;
      if (!opened && taskMountedRef.current && attachmentGenerationRef.current === generation) {
        attachmentNativeActivityRef.current = false;
        setAttachmentBusy(false);
      }
    }
  };
  const saveImageEditor = async (
    strokes: readonly MobileImageAnnotationStroke[],
    burned: MobileBurnedImage | undefined,
    signal: AbortSignal
  ): Promise<void> => {
    const lease = imageEditorLeaseRef.current;
    if (!lease) throw new Error(mobileMessage(locale, "task.error.imageEditorClosed"));
    const result = await client.commitComposerImageEditor(lease.session.leaseId, strokes, burned, signal);
    const identity = draftIdentityRef.current;
    if (!taskMountedRef.current || imageEditorLeaseRef.current !== lease || result.surface !== "task"
      || !identity || lease.scopeKey !== mobileComposerDraftIdentityKey(identity)) {
      throw new Error(mobileMessage(locale, "task.error.imageEditorTask"));
    }
    composerDraftRef.current = result.draft;
    setDraft(result.draft);
    const selection = composerSelectionRef.current;
    const bounded = {
      start: Math.min(selection.start, result.draft.text.length),
      end: Math.min(selection.end, result.draft.text.length)
    };
    composerSelectionRef.current = bounded;
    setComposerSelection(bounded);
  };
  const insertSessionMention = (candidate: MobileSessionMentionCandidate): void => {
    const controls = sessionMentionControls;
    if (!controls || sessionMentionOwnerRef.current !== controls.surfaceOwnerKey || queueEditRef.current) {
      setSessionMentionsVisible(false);
      setSessionMentionError("");
      setLocalError(mobileMessage(locale, "task.error.taskReferenceChanged"));
      return;
    }
    try {
      const result = insertMobileSessionMention(draft, composerSelection, candidate, randomUUID());
      setDraft(result.draft);
      setComposerSelection(result.selection);
      if (draftIdentityRef.current) saveEditedTaskDraft(draftIdentityRef.current, result.draft);
      setSessionMentionsVisible(false);
      setSessionMentionError("");
      setTimeout(() => composerInputRef.current?.focus(), 0);
    } catch (error) {
      setSessionMentionError(errorText(error));
    }
  };
  const insertWorkspaceMention = async (
    surfaceOwnerKey: string,
    candidate: MobileWorkspaceMentionCandidate,
    lineRange?: MobileWorkspaceLineRange
  ): Promise<void> => {
    const queueOwner = queueEditRef.current;
    const controls = queueOwner === undefined ? workspaceMentionControls : queueDirectoryControls;
    const identity = draftIdentityRef.current;
    if (!controls || controls.surfaceOwnerKey !== surfaceOwnerKey
      || workspaceMentionOwnerRef.current !== surfaceOwnerKey || !identity
      || queueOwner !== undefined && (!candidate.directory || lineRange !== undefined)) {
      setWorkspaceMentionsVisible(false);
      throw new Error(mobileMessage(locale, "task.error.workspaceReferenceChanged"));
    }
    if (lineRange !== undefined && !controls.policy.lineRanges) {
      throw new Error(mobileMessage(locale, "task.error.workspaceLineUnsupported"));
    }
    const current = await client.validateTaskWorkspaceMentionCandidate(surfaceOwnerKey, candidate);
    const latestControls = client.taskWorkspaceMentionControls();
    if (!latestControls || latestControls.surfaceOwnerKey !== surfaceOwnerKey
      || workspaceMentionOwnerRef.current !== surfaceOwnerKey || queueEditRef.current !== queueOwner
      || queueOwner !== undefined && latestControls.policy.queueDirectories !== true
      || !draftIdentityRef.current
      || mobileComposerDraftIdentityKey(draftIdentityRef.current) !== mobileComposerDraftIdentityKey(identity)) {
      setWorkspaceMentionsVisible(false);
      throw new Error(mobileMessage(locale, "task.error.workspaceChecking"));
    }
    const currentDraft = composerDraftRef.current;
    const currentSelection = composerSelectionRef.current;
    const result = insertMobileWorkspaceMention(currentDraft, currentSelection, {
      ...current,
      ...(lineRange === undefined ? {} : { lineRange })
    }, randomUUID());
    if (queueOwner !== undefined) {
      if (queueOwner.textSplices.length <= maximumMobileQueueTextEditSplices) {
        const { start, end } = result.replacedRange;
        queueOwner.textSplices.push(create(QueueTextEditSpliceSchema, {
          start, end, replacementText: result.draft.text.slice(start, result.selection.end)
        }));
      }
      composerDraftRef.current = result.draft;
      composerSelectionRef.current = result.selection;
    }
    setDraft(result.draft);
    setComposerSelection(result.selection);
    if (queueOwner === undefined) saveEditedTaskDraft(identity, result.draft);
    setWorkspaceMentionsVisible(false);
    setTimeout(() => composerInputRef.current?.focus(), 0);
  };
  const insertCatalogMention = async (
    surfaceOwnerKey: string,
    candidate: MobileCatalogMentionCandidate
  ): Promise<void> => {
    const controls = catalogMentionControls;
    const identity = draftIdentityRef.current;
    if (!controls || controls.surfaceOwnerKey !== surfaceOwnerKey
      || catalogMentionOwnerRef.current !== surfaceOwnerKey || queueEditRef.current || !identity) {
      setCatalogMentionsVisible(false);
      throw new Error(mobileMessage(locale, "task.error.catalogReferenceChanged"));
    }
    const current = await client.validateTaskCatalogMentionCandidate(surfaceOwnerKey, candidate);
    const latestControls = client.taskCatalogMentionControls();
    if (!latestControls || latestControls.surfaceOwnerKey !== surfaceOwnerKey
      || catalogMentionOwnerRef.current !== surfaceOwnerKey || queueEditRef.current
      || !draftIdentityRef.current
      || mobileComposerDraftIdentityKey(draftIdentityRef.current) !== mobileComposerDraftIdentityKey(identity)) {
      setCatalogMentionsVisible(false);
      throw new Error(mobileMessage(locale, "task.error.catalogChecking"));
    }
    const result = current.kind === "resource"
      ? insertMobileResourceMention(draft, composerSelection, current, randomUUID())
      : insertMobileArtifactMention(draft, composerSelection, current, randomUUID());
    setDraft(result.draft);
    setComposerSelection(result.selection);
    saveEditedTaskDraft(identity, result.draft);
    setCatalogMentionsVisible(false);
    setTimeout(() => composerInputRef.current?.focus(), 0);
  };
  const removeComposerMention = (mentionId: string): void => {
    try {
      const result = removeMobileComposerMention(draft, mentionId);
      setDraft(result.draft);
      setComposerSelection(result.selection);
      if (draftIdentityRef.current) saveEditedTaskDraft(draftIdentityRef.current, result.draft);
    } catch (error) {
      setLocalError(errorText(error));
    }
  };
  const pasteClipboardText = async (request?: MobileComposerRichPasteRequest): Promise<void> => {
    const identity = draftIdentityRef.current;
    const captured = request?.draft ?? composerDraftRef.current;
    const selection = request?.selection ?? composerSelectionRef.current;
    const ownerSnapshot = client.state.owner;
    const workspacePathControls = client.taskWorkspacePathPasteControls();
    if (!identity || !composerPasteEditableRef.current || AppState.currentState !== "active") {
      setLocalError(mobileMessage(locale, "task.error.returnActiveTaskPaste"));
      return;
    }
    const identityKey = mobileComposerDraftIdentityKey(identity);
    setLocalError("");
    try {
      const text = request?.text ?? await Clipboard.getStringAsync();
      if (!taskMountedRef.current || draftIdentityRef.current === undefined
        || mobileComposerDraftIdentityKey(draftIdentityRef.current) !== identityKey
        || composerDraftRef.current !== captured
        || composerSelectionRef.current.start !== selection.start
        || composerSelectionRef.current.end !== selection.end
        || !composerPasteEditableRef.current || queueEditRef.current
        || client.taskDraftProfileId() !== identity.profileId || client.state.selectedId !== identity.sessionId
        || client.state.owner !== ownerSnapshot
        || client.state.status === "unpaired" || client.state.status === "revoked"
        || AppState.currentState !== "active") {
        throw new Error(mobileMessage(locale, "task.error.taskClipboardChanged"));
      }
      const pathCandidates = workspacePathControls !== undefined && !isLongMobileComposerPaste(text)
        ? findMobileComposerWorkspacePathCandidates(text, workspacePathControls.serverPathDisplay)
        : [];
      let pathResolutions = [] as Awaited<ReturnType<typeof client.validateTaskWorkspacePathPasteCandidates>>;
      if (workspacePathControls !== undefined && pathCandidates.length > 0) {
        try {
          pathResolutions = await client.validateTaskWorkspacePathPasteCandidates(
            workspacePathControls.surfaceOwnerKey,
            pathCandidates.map((candidate) => candidate.relativePath)
          );
        } catch (failure) {
          if (client.taskWorkspacePathPasteControls()?.surfaceOwnerKey
            !== workspacePathControls.surfaceOwnerKey) throw failure;
          pathResolutions = [];
        }
        if (!taskMountedRef.current || draftIdentityRef.current === undefined
          || mobileComposerDraftIdentityKey(draftIdentityRef.current) !== identityKey
          || composerDraftRef.current !== captured
          || composerSelectionRef.current.start !== selection.start
          || composerSelectionRef.current.end !== selection.end
          || !composerPasteEditableRef.current || queueEditRef.current
          || client.taskDraftProfileId() !== identity.profileId || client.state.selectedId !== identity.sessionId
          || client.state.owner !== ownerSnapshot
          || client.taskWorkspacePathPasteControls()?.surfaceOwnerKey
            !== workspacePathControls.surfaceOwnerKey
          || client.state.status !== "connected" || AppState.currentState !== "active") {
          throw new Error(mobileMessage(locale, "task.error.taskWorkspaceChanged"));
        }
      }
      const result = insertMobileStructuredClipboardText(
        captured,
        selection,
        text,
        () => randomUUID(),
        {
          ...(workspacePathControls === undefined ? {} : { workspacePath: {
            workspaceId: workspacePathControls.workspaceId,
            serverPathDisplay: workspacePathControls.serverPathDisplay,
            resolutions: pathResolutions
          } }),
          ...(client.state.status === "connected" && client.state.activeProfileId === identity.profileId
            && client.state.taskSource?.kind !== "joined" && client.taskHeaderSourceKey() && client.state.node?.serverId
            && !workerReadOnly && !partnerIdentity.partner && session && session.sessionId === identity.sessionId
            && !session.hidden && !session.derivationOrigin?.sideChat && !session.automationOrigin
            ? { messageOwner: { sessionId: identity.sessionId, profileId: identity.profileId, serverId: client.state.node.serverId } }
            : {})
        }
      );
      composerDraftRef.current = result.draft;
      composerSelectionRef.current = result.selection;
      setDraft(result.draft);
      setComposerSelection(result.selection);
      saveEditedTaskDraft(identity, result.draft);
      setTimeout(() => composerInputRef.current?.focus(), 0);
      if (result.insertedAtomIds.length > 0) {
        void enrichMobileComposerRouteReferences(
          result.draft,
          result.selection,
          result.insertedAtomIds,
          (target) => client.resolveComposerRouteReference(target)
        ).then((resolved) => {
          if (mobileComposerDraftsEqual(resolved.draft, result.draft)) return;
          if (!taskMountedRef.current || draftIdentityRef.current === undefined
            || mobileComposerDraftIdentityKey(draftIdentityRef.current) !== identityKey
            || composerDraftRef.current !== result.draft
            || composerSelectionRef.current.start !== result.selection.start
            || composerSelectionRef.current.end !== result.selection.end
            || !composerPasteEditableRef.current || queueEditRef.current
            || client.taskDraftProfileId() !== identity.profileId
            || client.state.selectedId !== identity.sessionId
            || client.state.owner !== ownerSnapshot
            || client.state.status !== "connected" || AppState.currentState !== "active") return;
          composerDraftRef.current = resolved.draft;
          composerSelectionRef.current = resolved.selection;
          setDraft(resolved.draft);
          setComposerSelection(resolved.selection);
          saveEditedTaskDraft(identity, resolved.draft);
        }).catch(() => undefined);
      }
    } catch (failure) {
      if (taskMountedRef.current && draftIdentityRef.current
        && mobileComposerDraftIdentityKey(draftIdentityRef.current) === identityKey) {
        setLocalError(errorText(failure));
      }
    }
  };
  const startClipboardImagePaste = (request: MobileComposerRichImagePasteStartRequest): boolean => {
    const controls = attachmentControls;
    const identity = draftIdentityRef.current;
    const current = composerDraftRef.current;
    if (!controls || !identity || controls.profileId !== identity.profileId || !controls.policy.images
      || request.draft !== current || request.count > controls.policy.maximumItems - current.attachments.length
      || attachmentOwnerRef.current !== controls.surfaceOwnerKey || !composerPasteEditableRef.current
      || imagePasteLeaseRef.current !== undefined || attachmentNativeActivityRef.current || queueEditRef.current
      || client.taskDraftProfileId() !== identity.profileId || client.state.selectedId !== identity.sessionId
      || client.state.status !== "connected" || client.state.busy || AppState.currentState !== "active") return false;
    const generation = ++attachmentGenerationRef.current;
    const controller = new AbortController();
    const snapshot = mobileComposerDrafts.readSnapshot(identity);
    void snapshot.catch(() => undefined);
    const lease: MobileTaskImagePasteLease = {
      controller,
      controls,
      count: request.count,
      draft: current,
      generation,
      identity,
      snapshot
    };
    imagePasteLeaseRef.current = lease;
    attachmentAbortRef.current = controller;
    attachmentNativeActivityRef.current = true;
    setRuntimeControlsVisible(false);
    setContextVisible(false);
    setNativeTreeVisible(false);
    setSessionMentionsVisible(false);
    setWorkspaceMentionsVisible(false);
    setCatalogMentionsVisible(false);
    setAttachmentBusy(true);
    setPastedImageCount(request.count);
    setLocalError("");
    return true;
  };
  const cancelClipboardImagePaste = (sourceDraft: MobileComposerDraft): void => {
    const lease = imagePasteLeaseRef.current;
    if (!lease || lease.draft !== sourceDraft) return;
    lease.controller.abort();
    imagePasteLeaseRef.current = undefined;
    if (attachmentAbortRef.current === lease.controller) attachmentAbortRef.current = undefined;
    attachmentNativeActivityRef.current = false;
    attachmentGenerationRef.current += 1;
    setPastedImageCount(0);
    setAttachmentBusy(false);
  };
  const pasteClipboardImages = async (request: MobileComposerRichImagePasteRequest): Promise<void> => {
    const lease = imagePasteLeaseRef.current;
    if (!lease || request.draft !== lease.draft || request.count !== request.images.length
      || request.count !== lease.count) {
      if (lease) cancelClipboardImagePaste(lease.draft);
      setLocalError(mobileMessage(locale, "task.error.clipboardBatchTask"));
      return;
    }
    const identityKey = mobileComposerDraftIdentityKey(lease.identity);
    try {
      const result = await commitMobileComposerImagePaste({
        buildDraft: (input) => input,
        files: mobileAttachmentFiles,
        flush: () => mobileComposerDrafts.flush(lease.identity),
        imagePaste: mobileComposerImagePaste,
        input: lease.draft,
        newId: randomUUID,
        payloads: request.images,
        policy: lease.controls.policy,
        profileId: lease.identity.profileId,
        readBackMatches: (committed) => {
          const retainedDraft = mobileComposerDrafts.readSync(lease.identity);
          return retainedDraft !== null && mobileComposerDraftsEqual(retainedDraft, committed);
        },
        saveIfRevision: (next, revision) => mobileComposerDrafts.saveIfRevision(lease.identity, next, revision, client.pairedTaskDraftReplayOwner?.(lease.identity)),
        signal: lease.controller.signal,
        snapshot: lease.snapshot,
        snapshotMatches: (stored) => mobileComposerDraftsEqual(stored ?? emptyMobileComposerDraft(), lease.draft),
        validateAuthority: () => {
          const currentIdentity = draftIdentityRef.current;
          const latest = client.taskAttachmentControls(true);
          if (!taskMountedRef.current || imagePasteLeaseRef.current !== lease
            || attachmentGenerationRef.current !== lease.generation
            || attachmentAbortRef.current !== lease.controller || lease.controller.signal.aborted
            || !currentIdentity || mobileComposerDraftIdentityKey(currentIdentity) !== identityKey
            || composerDraftRef.current !== lease.draft || queueEditRef.current
            || client.taskDraftProfileId() !== lease.identity.profileId
            || client.state.selectedId !== lease.identity.sessionId || client.state.status !== "connected"
            || client.state.busy || AppState.currentState !== "active"
            || attachmentOwnerRef.current !== lease.controls.surfaceOwnerKey
            || !sameMobileAttachmentControls(latest, lease.controls)) {
            throw new Error(mobileMessage(locale, "task.error.clipboardAttachmentChanged"));
          }
        }
      });
      const currentIdentity = draftIdentityRef.current;
      if (!taskMountedRef.current || imagePasteLeaseRef.current !== lease
        || attachmentGenerationRef.current !== lease.generation || !currentIdentity
        || mobileComposerDraftIdentityKey(currentIdentity) !== identityKey) return;
      composerDraftRef.current = result.draft;
      setDraft(result.draft);
      setComposerSelection(composerSelectionRef.current);
    } catch (failure) {
      const currentIdentity = draftIdentityRef.current;
      if (taskMountedRef.current && currentIdentity
        && mobileComposerDraftIdentityKey(currentIdentity) === identityKey && !queueEditRef.current) {
        const recovered = mobileComposerDrafts.readSync(lease.identity) ?? emptyMobileComposerDraft();
        const selection = boundedComposerSelection(composerSelectionRef.current, recovered.text.length);
        composerDraftRef.current = recovered;
        composerSelectionRef.current = selection;
        setDraft(recovered);
        setComposerSelection(selection);
        if (attachmentGenerationRef.current === lease.generation) setLocalError(errorText(failure));
      }
    } finally {
      if (imagePasteLeaseRef.current === lease) imagePasteLeaseRef.current = undefined;
      if (attachmentAbortRef.current === lease.controller) attachmentAbortRef.current = undefined;
      if (taskMountedRef.current && attachmentGenerationRef.current === lease.generation) {
        attachmentNativeActivityRef.current = false;
        setPastedImageCount(0);
        setAttachmentBusy(false);
      }
    }
  };
  const removeComposerAtom = (atomId: string): void => {
    const identity = draftIdentityRef.current;
    if (!identity || queueEditRef.current) return;
    try {
      const result = removeMobileComposerAtom(composerDraftRef.current, atomId);
      composerDraftRef.current = result.draft;
      composerSelectionRef.current = result.selection;
      setDraft(result.draft);
      setComposerSelection(result.selection);
      saveEditedTaskDraft(identity, result.draft);
      setComposerAtomId(undefined);
    } catch (failure) {
      setLocalError(errorText(failure));
    }
  };
  const savePastedTextAtom = (atomId: string, text: string): void => {
    const identity = draftIdentityRef.current;
    if (!identity || queueEditRef.current) return;
    try {
      const result = updateMobilePastedTextAtom(composerDraftRef.current, atomId, text);
      composerDraftRef.current = result.draft;
      composerSelectionRef.current = result.selection;
      setDraft(result.draft);
      setComposerSelection(result.selection);
      saveEditedTaskDraft(identity, result.draft);
      setComposerAtomId(undefined);
    } catch (failure) {
      setLocalError(errorText(failure));
    }
  };
  const openSideChatDraft = (authorityKey: string, draft?: MobileComposerDraft): void => {
    void client.openSideChat(authorityKey, draft).then(async (result) => {
      if (!taskMountedRef.current || client.taskSideChatControls()?.authorityKey !== authorityKey) return;
      if (result.kind === "opened") await client.select(result.sessionId);
      else if (result.kind === "unknown") setLocalError(mobileSideChatCopy(locale).unknown);
    }).catch((failure) => { if (taskMountedRef.current) setLocalError(errorText(failure)); });
  };
  const askInSideChat = (selection?: MobileComposerSelection): void => {
    const controls = client.taskSideChatControls();
    if (!controls?.canOpen || state.busy || voice.busy || attachmentBusy) return;
    let sideDraft: MobileComposerDraft | undefined;
    try {
      if (selection !== undefined) {
        const captured = quoteSelection;
        const identity = draftIdentityRef.current;
        if (!captured || !identity || captured.draftIdentityKey !== mobileComposerDraftIdentityKey(identity)
          || captured.draft !== (queueEditRef.current?.stashedDraft ?? composerDraftRef.current)
          || AppState.currentState !== "active") throw new Error(mobileMessage(locale, "task.error.quoteComposerChanged"));
        const latest = timelineRows(client.state.window
          ?? [...client.state.older, ...(client.state.detail?.timeline ?? []), ...client.state.live])
          .find((row) => row.eventId === captured.lease.sourceEventId && row.id === captured.lease.sourceMessageId);
        sideDraft = commitMobileQuoteSelection({ lease: captured.lease, currentSessionId: client.state.selectedId,
          latestRow: latest, selection, draft: emptyMobileComposerDraft(), atomId: randomUUID() }).draft;
      }
      setQuoteSelection(undefined);
      openSideChatDraft(controls.authorityKey, sideDraft);
    } catch (failure) { setLocalError(errorText(failure)); }
  };

  const addSelectedQuote = (selection: MobileComposerSelection): void => {
    const captured = quoteSelection;
    const identity = draftIdentityRef.current;
    if (!captured || !identity) return;
    const identityKey = mobileComposerDraftIdentityKey(identity);
    const activeQueueEdit = queueEditRef.current;
    const currentNormalDraft = activeQueueEdit?.stashedDraft ?? composerDraftRef.current;
    const latest = timelineRows(client.state.window
      ?? [...client.state.older, ...(client.state.detail?.timeline ?? []), ...client.state.live])
      .find((row) => row.eventId === captured.lease.sourceEventId && row.id === captured.lease.sourceMessageId);
    try {
      if (captured.draftIdentityKey !== identityKey || currentNormalDraft !== captured.draft
        || captured.queueLease !== activeQueueEdit?.lease || AppState.currentState !== "active") {
        throw new Error(mobileMessage(locale, "task.error.quoteComposerChanged"));
      }
      const result = commitMobileQuoteSelection({
        lease: captured.lease,
        currentSessionId: client.state.selectedId,
        latestRow: latest,
        selection,
        draft: currentNormalDraft,
        atomId: randomUUID()
      });
      if (activeQueueEdit === undefined) {
        composerDraftRef.current = result.draft;
        composerSelectionRef.current = result.selection;
        setDraft(result.draft);
        setComposerSelection(result.selection);
      } else {
        const updated = { ...activeQueueEdit, stashedDraft: result.draft };
        queueEditRef.current = updated;
        setQueueEdit(updated);
      }
      saveEditedTaskDraft(identity, result.draft);
      setQuoteSelection(undefined);
    } catch (failure) {
      setQuoteSelection(undefined);
      setLocalError(errorText(failure));
    }
  };
  const nativeMessageQuoteAction = (row: TimelineRow): MobileMessageQuoteAction | undefined => {
    const owner = nativeQuoteOwner;
    const lease = owner === undefined || state.selectedId === undefined ? undefined : captureMobileQuoteSelection(state.selectedId, row, "timeline");
    if (owner === undefined || lease === undefined) return undefined;
    return {
      source: JSON.stringify([owner.source, owner.draft, lease.sourceMessageId, lease.sourceEventId]),
      label: mobileMessage(locale, "actions.quoteSelection"),
      onQuote: (selection) => {
        const identity = draftIdentityRef.current;
        const current = client.state;
        if (!identity || nativeQuoteOwnerRef.current !== owner || !taskMetadataCurrent(owner.source)
          || mobileComposerDraftIdentityKey(identity) !== owner.draft || queueEditRef.current !== undefined
          || current.selectedId !== lease.sessionId) return;
        const latest = timelineRows(current.window ?? [...current.older, ...(current.detail?.timeline ?? []), ...current.live])
          .find(item => item.id === lease.sourceMessageId && item.eventId === lease.sourceEventId);
        try {
          const result = commitMobileQuoteSelection({ lease, currentSessionId: current.selectedId, latestRow: latest,
            selection, draft: composerDraftRef.current, atomId: randomUUID() });
          saveNormalDraft(result.draft, identity);
        } catch (failure) { setLocalError(errorText(failure, locale)); }
      }
    };
  };
  const copyPublicTaskLink = async (message?: TimelineRow): Promise<void> => {
    if (copyInFlightRef.current || mobileCopyLinks.busy) {
      setLocalError(mobileMessage(locale, "actions.copyLinkBusy"));
      return;
    }
    const initial = projectMobileNativeIntentSnapshot(client.state);
    const sessionId = initial.selectedSessionId;
    if (!sessionId || (message !== undefined
      && (!message.completed || (message.kind !== "user" && message.kind !== "assistant")
        || !mobileMessageLinkAvailable(client.state, message)))) {
      setLocalError(mobileMessage(locale, "actions.copyLinkFailed"));
      return;
    }
    const authority = claimMobileCopyLinkAuthority(initial, {
      sessionId,
      requiresSelectedSession: true,
      ...(message === undefined ? {} : { messageId: message.id, messageEventId: message.eventId })
    });
    if (!authority) {
      setLocalError(mobileMessage(locale, "actions.copyLinkFailed"));
      return;
    }
    const request = ++copyGenerationRef.current;
    copyInFlightRef.current = true;
    setCopyBusy(true);
    setComposerNotice("");
    setLocalError("");
    try {
      if (authority.serverId === undefined) throw new Error("The task source is unavailable.");
      const link = authority.messageId === undefined
        ? buildMobileTaskDeepLink(authority.sessionId, authority.serverId)
        : buildMobileMessageDeepLink(authority.sessionId, authority.messageId, authority.messageEventId, authority.serverId);
      const result = await mobileCopyLinks.copy(link);
      if (!taskMountedRef.current || copyGenerationRef.current !== request) return;
      if (!mobileCopyLinkAuthorityMatches(authority, projectMobileNativeIntentSnapshot(client.state))) return;
      if (result === "busy") setLocalError(mobileMessage(locale, "actions.copyLinkBusy"));
      else setComposerNotice(mobileMessage(locale,
        authority.messageId === undefined ? "actions.taskLinkCopied" : "actions.messageLinkCopied"));
    } catch {
      if (taskMountedRef.current && copyGenerationRef.current === request) {
        setLocalError(mobileMessage(locale, "actions.copyLinkFailed"));
      }
    } finally {
      copyInFlightRef.current = false;
      if (taskMountedRef.current) setCopyBusy(false);
    }
  };
  const copyPublicMessageText = async (message: TimelineRow): Promise<void> => {
    if (copyInFlightRef.current || mobileCopyLinks.busy) return;
    const initial = projectMobileNativeIntentSnapshot(client.state);
    if (!initial.selectedSessionId) return;
    const authority = claimMobileCopyLinkAuthority(initial, { sessionId: initial.selectedSessionId,
      requiresSelectedSession: true, messageId: message.id, messageEventId: message.eventId });
    if (!authority || !mobileMessageShareable(message)) return;
    const text = buildMobileMessageCopyText(message, locale);
    const owner = client.state.owner?.generation;
    const generation = client.state.detail?.generation;
    const request = ++copyGenerationRef.current;
    const current = (): boolean => taskMountedRef.current && copyGenerationRef.current === request
      && AppState.currentState === "active" && client.state.owner?.generation === owner
      && client.state.detail?.generation === generation
      && mobileCopyLinkAuthorityMatches(authority, projectMobileNativeIntentSnapshot(client.state));
    copyInFlightRef.current = true; setCopyBusy(true); setComposerNotice(""); setLocalError("");
    try {
      const result = await filesClipboard.copy({ text, kind: "source", assertCurrent: (signal) => {
        signal?.throwIfAborted();
        const latest = timelineRows(client.state.window
          ?? [...client.state.older, ...(client.state.detail?.timeline ?? []), ...client.state.live])
          .find(row => row.id === message.id && row.eventId === message.eventId);
        if (!current() || !latest || !mobileMessageShareable(latest) || buildMobileMessageCopyText(latest, locale) !== text) {
          throw new Error("The public message changed before copying.");
        }
      } });
      if (!current() || result === "retired") return;
      if (result === "copied") setComposerNotice(mobileMessage(locale, "actions.messageCopied"));
      else setLocalError(mobileMessage(locale, result === "unknown" ? "actions.copyMessageUnknown" : "actions.copyMessageFailed"));
    } finally {
      copyInFlightRef.current = false;
      if (taskMountedRef.current) setCopyBusy(false);
    }
  };
  const runMessageAction = (action: MobileMessageActionId): void => {
    const selected = messageAction;
    setMessageAction(undefined);
    if ((state.status !== "connected" && state.status !== "offline") || !selected) return;
    if (client.state.selectedId !== selected.sessionId || client.state.activeProfileId !== selected.profileId
      || selected.ownerKey !== client.taskHeaderSourceKey() || AppState.currentState !== "active") return;
    const latest = timelineRows(client.state.window
      ?? [...client.state.older, ...(client.state.detail?.timeline ?? []), ...client.state.live])
      .find((row) => row.id === selected.row.id && row.eventId === selected.row.eventId && row.completed
        && (row.kind === "user" || row.kind === "assistant"));
    if (!latest || !mobileMessageShareable(latest)) return;
    if (action === "copy-text") {
      void copyPublicMessageText(latest);
      return;
    }
    if (action === "copy-link") {
      void copyPublicTaskLink(latest);
      return;
    }
    if (action === 'reply') {
      const identity = draftIdentityRef.current, active = queueEditRef.current, generation = session?.nativeBinding?.runtimeGeneration;
      if (!identity || !generation || !partnerIdentity.partner || !composerOwnerReady || voice.busy || latest.partnerPrivateOrigin
        || identity.profileId !== client.taskDraftProfileId() || identity.sessionId !== selected.sessionId) return;
      const text = buildMobileMessageCopyText(latest, locale).replace(/\s+/gu, ' ').trim();
      const replyQuote = normalizeMobileReplyQuote({ generation: generation.toString(), eventId: latest.eventId, messageId: latest.id,
        role: latest.kind, excerpt: text.length > 280 ? text.slice(0, 279) + '…' : text });
      const next = { ...(active?.stashedDraft ?? composerDraftRef.current), replyQuote };
      if (active) { const updated = { ...active, stashedDraft: next }; queueEditRef.current = updated; setQueueEdit(updated); saveEditedTaskDraft(identity, next); }
      else { saveNormalDraft(next, identity); composerInputRef.current?.focus(); }
      return;
    }
    if (action === "add-to-composer") {
      const identity = draftIdentityRef.current, active = queueEditRef.current, current = client.state;
      const source = selected.referenceSource;
      const reference = selected.reference;
      if (!reference || !source || !identity || !composerOwnerReady || voice.busy || selected.queueLease !== active?.lease
        || identity.profileId !== client.taskDraftProfileId() || identity.sessionId !== selected.sessionId) return;
      const sameReferenceSource = (): boolean => {
        const latest = client.state;
        if (latest.activeProfileId !== selected.profileId || latest.selectedId !== selected.sessionId
          || client.taskHeaderSourceKey() !== selected.ownerKey) return false;
        if (latest.status === "connected" && selected.ownerKey !== undefined
          && source.taskSource?.kind !== "joined" && latest.taskSource?.kind !== "joined") return true;
        return source.owner === latest.owner && source.detail === latest.detail && source.taskSource === latest.taskSource;
      };
      if (!sameReferenceSource()) return;
      try {
        const result = commitMobileMessageReference({ lease: reference, ownerKey: client.taskHeaderSourceKey() ?? blockOwnerKey,
          draftOwnerKey: mobileComposerDraftIdentityKey(identity), sessionId: current.selectedId, row: latest,
          draft: active?.stashedDraft ?? composerDraftRef.current, locale, atomId: `message-reference-${randomUUID()}` });
        if (active) {
          const updated = { ...active, stashedDraft: result.draft }; queueEditRef.current = updated; setQueueEdit(updated);
          saveEditedTaskDraft(identity, result.draft);
        } else {
          saveNormalDraft(result.draft, identity); setComposerSelection(result.selection); composerSelectionRef.current = result.selection;
          setTimeout(() => { if (taskMountedRef.current && AppState.currentState === "active" && draftIdentityRef.current
            && sameReferenceSource() && mobileComposerDraftIdentityKey(draftIdentityRef.current) === reference.draftOwnerKey) composerInputRef.current?.focus(); }, 0);
        }
      } catch { setLocalError(mobileMessage(locale, "task.error.messageReferenceFailed")); }
      return;
    }
    if (state.status !== "connected" || voice.busy) return;
    if (workerReadOnly && ["fork", "rewind", "delete"].includes(action)) return;
    if (action === "side-chat") {
      if (workerReadOnly || partnerIdentity.partner || state.busy || attachmentBusy || queueEditRef.current) return;
      const controls = client.taskSideChatControls();
      if (!controls?.canOpen || controls.sourceSessionId !== selected.sessionId) return;
      try { openSideChatDraft(controls.authorityKey, createMobileSideChatMessageDraft(selected.sessionId, selected.row, latest, locale, randomUUID())); }
      catch (failure) { setLocalError(errorText(failure)); }
      return;
    }
    if (action === "fork") {
      if (state.busy || attachmentBusy || !client.taskMessageForkControls(latest.eventId)?.canFork) return;
      setSessionMentionsVisible(false); setWorkspaceMentionsVisible(false); setCatalogMentionsVisible(false);
      setContextVisible(false); setRuntimeControlsVisible(false); setNativeTreeVisible(false); setCloneVisible(false);
      setRewindEventId(undefined);
      setForkEventId(latest.eventId);
      return;
    }
    if (action === "rewind") {
      if (state.busy || attachmentBusy || queueEditRef.current || !client.taskMessageRewindControls(latest.eventId)?.canRewind) return;
      setSessionMentionsVisible(false); setWorkspaceMentionsVisible(false); setCatalogMentionsVisible(false);
      setContextVisible(false); setRuntimeControlsVisible(false); setNativeTreeVisible(false); setCloneVisible(false); setForkEventId(undefined);
      setRewindEventId(latest.eventId);
      return;
    }
    if (action === "share-image") {
      if (!conversationShareDisabled) conversationShare.enter(latest.id);
      return;
    }
    if (action === "quote-selection") {
      const identity = draftIdentityRef.current;
      const lease = captureMobileQuoteSelection(selected.sessionId, latest);
      if (!identity || !lease || queueEditRef.current?.lease.sessionId !== undefined
        && queueEditRef.current.lease.sessionId !== selected.sessionId) {
        setLocalError(mobileMessage(locale, "task.error.quoteUnavailable"));
        return;
      }
      const activeQueueEdit = queueEditRef.current;
      const normalDraft = activeQueueEdit?.stashedDraft ?? composerDraftRef.current;
      setQuoteSelection({
        lease,
        draft: normalDraft,
        draftIdentityKey: mobileComposerDraftIdentityKey(identity),
        ...(activeQueueEdit === undefined ? {} : { queueLease: activeQueueEdit.lease })
      });
      return;
    }
    if (!client.canDeleteMessage(latest.eventId)) {
      setLocalError(mobileMessage(locale, "task.error.messageNotDeletable"));
      return;
    }
    Alert.alert(
      mobileMessage(locale, "actions.deleteMessageTitle"),
      mobileMessage(locale, "actions.deleteMessageBody"),
      [
        { text: mobileMessage(locale, "common.cancel"), style: "cancel" },
        { text: mobileMessage(locale, "common.delete"), style: "destructive", onPress: () => {
          setLocalError("");
          void client.deleteMessage(latest.eventId).catch((error) => {
            if (taskMountedRef.current) setLocalError(errorText(error));
          });
        } }
      ]
    );
  };
  const beginQueueEdit = async (item: QueueItem): Promise<void> => {
    const profileId = state.activeProfileId;
    if (!profileId || state.status !== "connected" || !composerOwnerReady || interactions.length > 0 || voice.busy) return;
    const stashedDraft = draft;
    setSessionMentionsVisible(false);
    setWorkspaceMentionsVisible(false);
    setCatalogMentionsVisible(false);
    setLocalError("");
    try {
      const lease = await client.beginQueueEdit(item.queueItemId);
      if (!taskMountedRef.current || client.state.activeProfileId !== profileId
        || client.state.selectedId !== lease.sessionId) {
        await client.cancelQueueEdit(lease).catch(() => undefined);
        return;
      }
      const textSplices: QueueTextEditSplice[] = [];
      const active = { lease, profileId, stashedDraft, textSplices };
      queueEditRef.current = active;
      setQueueEdit(active);
      const queuedDraft = plainTextMobileComposerDraft(lease.text);
      composerDraftRef.current = queuedDraft;
      setDraft(queuedDraft);
      composerSelectionRef.current = { start: queuedDraft.text.length, end: queuedDraft.text.length };
      setComposerSelection({ start: queuedDraft.text.length, end: queuedDraft.text.length });
    } catch (error) {
      if (taskMountedRef.current) setLocalError(errorText(error));
    }
  };
  const cancelQueueEdit = (): void => {
    const active = queueEditRef.current;
    if (!active) return;
    setWorkspaceMentionsVisible(false);
    setLocalError("");
    void client.cancelQueueEdit(active.lease).then(() => {
      if (!taskMountedRef.current || queueEditRef.current !== active) return;
      queueEditRef.current = undefined;
      setQueueEdit(undefined);
      setDraft(active.stashedDraft);
      setComposerSelection({ start: active.stashedDraft.text.length, end: active.stashedDraft.text.length });
    }).catch((error) => {
      if (taskMountedRef.current) setLocalError(errorText(error));
    });
  };
  useEffect(() => {
    const active = queueEditRef.current;
    if (!active || interactions.length === 0) return;
    void client.cancelQueueEdit(active.lease).then(() => {
      if (!taskMountedRef.current || queueEditRef.current !== active) return;
      queueEditRef.current = undefined;
      setQueueEdit(undefined);
      if (client.state.activeProfileId === active.profileId && client.state.selectedId === active.lease.sessionId) {
        setDraft(active.stashedDraft);
        setComposerSelection({ start: active.stashedDraft.text.length, end: active.stashedDraft.text.length });
      }
    }).catch((error) => {
      if (taskMountedRef.current) setLocalError(errorText(error));
    });
  }, [interactionIdsKey, state.activeProfileId, state.selectedId]);
  const submitComposer = async (deliveryMode = QueueDeliveryMode.PROMPT): Promise<void> => {
    if (voice.busy) return;
    setLocalError("");
    const active = queueEditRef.current;
    let appCommandStarted = false;
    let sendFollow: MobileTaskSendFollow | undefined;
    let optimisticLease: { readonly sessionId: string; readonly operationId: string; readonly ownerKey: string; progress: MobilePendingSendProgress } | undefined;
    const retireOptimisticLease = (): void => {
      const lease = optimisticLease;
      if (!lease) return;
      optimisticLease = undefined;
      setOptimisticUserRows((current) => retireMobileOptimisticUserRow(
        current,
        lease.sessionId,
        lease.operationId
      ));
    };
    try {
      if (!active) {
        const identity = draftIdentityRef.current;
        const sourceDraft = composerDraftRef.current;
        const intent = mobileAppCommandIntent(sourceDraft);
        const runtimeSide = intent === "sideChat" && runtimeCommandPaletteStatus === "ready"
          && runtimeCommandCatalog?.items.some(candidate => candidate.name.toLowerCase() === "side");
        if (intent !== undefined && !runtimeSide && state.taskSource?.kind !== "joined") {
          const controls = client.taskAppCommandControls();
          const invocation = parseMobileAppCommand(sourceDraft, controls);
          if (!identity || !controls || !invocation) {
            throw new Error(mobileMessage(locale, "task.error.commandInvalid"));
          }
          if (composerOperationPending) return;
          const helpItems = controls.surfaceOwnerKey === appCommandControls?.surfaceOwnerKey
            ? [...mergeMobileCommandPaletteCandidates(
                controls,
                runtimeCommandPaletteStatus === "ready" ? runtimeCommandCatalog?.items : undefined
              )]
            : [...mobileAppCommandCandidates(controls)];
          appCommandStarted = true;
          setAppCommandRunning(true);
          setRuntimeCommandDraftLease(undefined);
          const outcome = await client.executeTaskAppCommand(controls.surfaceOwnerKey, invocation, sourceDraft);
          const currentIdentity = draftIdentityRef.current;
          if (taskMountedRef.current && currentIdentity
            && mobileComposerDraftIdentityKey(currentIdentity) === mobileComposerDraftIdentityKey(identity)) {
            const retained = mobileComposerDrafts.readSync(identity);
            const next = retained ?? emptyMobileComposerDraft();
            composerDraftRef.current = next;
            setDraft(next);
            const selection = { start: next.text.length, end: next.text.length };
            composerSelectionRef.current = selection;
            setComposerSelection(selection);
          }
          if (!taskMountedRef.current) return;
          if (outcome.kind === "help") {
            setCommandHelpItems(helpItems);
          } else if (outcome.status === "unknown") {
            setComposerNotice(outcome.kind === "sideChat" ? mobileSideChatCopy(locale).unknown : mobileMessage(locale, "task.command.unknown"));
          } else if (outcome.status === "rejected") {
            setLocalError(mobileMessage(locale, "task.command.rejected"));
          } else if (outcome.kind === "userShell") {
            setComposerNotice(mobileMessage(locale, "task.command.shellComplete"));
          } else if (outcome.kind === "sessionReset") {
            setComposerNotice(mobileMessage(locale, "task.command.contextCleared"));
          } else if (outcome.kind === "review") {
            setComposerNotice(mobileMessage(locale, "task.command.reviewStarted"));
          }
          return;
        }
        const operationId = randomUUID();
        const rebalanceSource = client.taskHeaderSourceKey();
        const list = timelineListRef.current;
        if (list && sendFollowOwner && rebalanceSource === sendFollowOwner.sourceKey
          && client.state.window === state.window && AppState.currentState === "active") {
          initialTimelineTail.finished = true;
          sendFollow = { owner: sendFollowOwner, operationId, list, listKey: timelineListKey, draftKey: draftIdentityKey,
            window: state.window, messageFocusId: activeMessageFocusId };
        }
        retireSendFollowForTimeline();
        latestSendFollowRef.current = sendFollow;
        const accepted = await client.send(sourceDraft, {
          operationId,
          ordinarySourceKey: sendFollowSource,
          deliveryMode,
          onAcceptedRefresh: refreshCurrent => {
            if (!sendFollow || sendFollow.list !== timelineListRef.current || client.taskHeaderSourceKey() !== sendFollow.owner.sourceKey
              || client.state.window !== sendFollow.window) return;
            if (sendFollow.window !== undefined && (latestSendFollowRef.current !== sendFollow || !taskMountedRef.current
              || AppState.currentState !== "active" || client.state.historyBusy)) return;
            sendFollow.refreshCurrent = refreshCurrent;
            ownedSendRefreshRef.current = sendFollow;
            if (sendFollow.window !== undefined) {
              sendFollow.consumedAnchor = true;
              sendFollow.window = undefined;
              client.latest();
              if (messageFocus) onMessageFocusConsumed?.(messageFocus);
              if (replyQuoteFocus) setReplyQuoteFocus((current) => current === replyQuoteFocus ? undefined : current);
            }
          },
          confirmRebalance: (suggestion, signal) => confirmMobileProviderRebalance(suggestion, { signal, locale,
            current: () => taskMountedRef.current && !!rebalanceSource && client.taskHeaderSourceKey() === rebalanceSource
              && composerDraftRef.current === sourceDraft && identity !== undefined && draftIdentityRef.current !== undefined
              && mobileComposerDraftIdentityKey(draftIdentityRef.current) === mobileComposerDraftIdentityKey(identity),
            subscribe: listener => client.subscribe(() => listener()) }),
          onProgress: (progress) => {
            const current = client.state;
            if (!taskMountedRef.current || !identity || current.status !== "connected" && current.status !== "offline"
              || client.taskDraftProfileId() !== identity.profileId || current.selectedId !== identity.sessionId
              || current.window !== undefined) return;
            const ownerKey = client.taskPresentationOwnerKey(current.status === "offline");
            if (!ownerKey) return;
            if (optimisticLease) {
              if (optimisticLease.ownerKey !== ownerKey) return;
              optimisticLease.progress = progress;
              setOptimisticUserRows(rows => updateMobileOptimisticUserRow(rows, ownerKey, identity.sessionId, operationId, progress));
              return;
            }
            const currentObservedRows = timelineRows(
              current.window ?? [...current.older, ...(current.detail?.timeline ?? []), ...current.live]
            );
            optimisticLease = { sessionId: identity.sessionId, operationId, ownerKey, progress };
            setOptimisticUserRows((currentRows) => appendMobileOptimisticUserRow(
              currentRows.filter(row => row.row.pendingSend?.phase !== "failed"),
              currentObservedRows,
              ownerKey,
              identity.sessionId,
              operationId,
              progress.input,
              progress
            ));
          }
        });
        if (!accepted) {
          if (latestSendFollowRef.current === sendFollow) latestSendFollowRef.current = undefined;
          if (optimisticLease && identity && client.state.activeProfileId === identity.profileId && client.state.selectedId === identity.sessionId) {
            const lease = optimisticLease;
            const unknown = client.state.pending.some(item => item.operationId === operationId && item.state === "unknown");
            const progress: MobilePendingSendProgress = { ...lease.progress, phase: unknown ? "unknown" : "failed" };
            setOptimisticUserRows(rows => updateMobileOptimisticUserRow(rows, lease.ownerKey, lease.sessionId, operationId, progress));
            optimisticLease = undefined;
          } else retireOptimisticLease();
          if (identity && draftIdentityRef.current
            && mobileComposerDraftIdentityKey(draftIdentityRef.current) === mobileComposerDraftIdentityKey(identity)) {
            const retainedDraft = mobileComposerDrafts.readSync(identity);
            if (retainedDraft) saveNormalDraft(retainedDraft, identity);
          }
          return;
        }
        if (sendFollow) {
          if (currentSendFollow(sendFollow)) setAcceptedSendFollowId(sendFollow.operationId);
          else if (latestSendFollowRef.current === sendFollow) latestSendFollowRef.current = undefined;
        }
        if (optimisticLease) {
          const lease = optimisticLease;
          setOptimisticUserRows((current) => markMobileOptimisticUserRowSubmitted(
            updateMobileOptimisticUserRow(current, lease.ownerKey, lease.sessionId, operationId,
              { ...lease.progress, phase: "queued" }),
            lease.sessionId,
            lease.operationId
          ));
        }
        optimisticLease = undefined;
        if (!identity) {
          setDraft(emptyMobileComposerDraft());
          setComposerSelection({ start: 0, end: 0 });
          return;
        }
        if (draftIdentityRef.current
          && mobileComposerDraftIdentityKey(draftIdentityRef.current) === mobileComposerDraftIdentityKey(identity)
          && !queueEditRef.current && mobileComposerDrafts.readSync(identity) === null) {
          setDraft(emptyMobileComposerDraft());
          setComposerSelection({ start: 0, end: 0 });
        }
        return;
      }
      const queuedDraft = composerDraftRef.current;
      const directories = queuedDraft.mentions.flatMap(mention => mention.kind === "workspace" && mention.directory ? [mention] : []);
      if (!await client.saveQueueEdit(active.lease, queuedDraft.text, deliveryMode === QueueDeliveryMode.STEER ? deliveryMode : undefined,
        directories, active.textSplices)) return;
      if (queueEditRef.current !== active) return;
      queueEditRef.current = undefined;
      setQueueEdit(undefined);
      setDraft(active.stashedDraft);
      setComposerSelection({ start: active.stashedDraft.text.length, end: active.stashedDraft.text.length });
    } catch (error) {
      if (latestSendFollowRef.current === sendFollow) latestSendFollowRef.current = undefined;
      const failed = optimisticLease;
      if (failed && taskMountedRef.current && client.taskPresentationOwnerKey(client.state.status === "offline") === failed.ownerKey) {
        setOptimisticUserRows(rows => updateMobileOptimisticUserRow(rows, failed.ownerKey, failed.sessionId, failed.operationId,
          { ...failed.progress, phase: "failed", error: errorText(error).slice(0, 4_096) }));
        optimisticLease = undefined;
      } else retireOptimisticLease();
      if (taskMountedRef.current) {
        const identity = draftIdentityRef.current;
        if (identity && !queueEditRef.current) {
          const retainedDraft = mobileComposerDrafts.readSync(identity);
          if (retainedDraft) saveNormalDraft(retainedDraft, identity);
        }
        setLocalError(errorText(error));
      }
    } finally {
      if (ownedSendRefreshRef.current === sendFollow) ownedSendRefreshRef.current = undefined;
      if (appCommandStarted && taskMountedRef.current) setAppCommandRunning(false);
    }
  };
  const mutateQueue = (action: () => Promise<unknown>): void => {
    setLocalError("");
    void action().catch((error) => {
      if (taskMountedRef.current) setLocalError(errorText(error));
    });
  };
  taskHomeNavigationPortsRef.current = {
    readScope: () => {
      if (!taskMountedRef.current || AppState.currentState !== "active") return undefined;
      const current = client.state;
      const selected = current.detail?.sessions.find((item) => item.sessionId === current.selectedId)
        ?? (current.taskSource?.kind === "joined" ? undefined : current.owner?.sessions.find((item) => item.sessionId === current.selectedId));
      const joined = current.taskSource?.kind === "joined" ? current.taskSource : undefined;
      return { sourceKey: mobileHomeSourceKey(current), sessionId: current.selectedId,
        taskKey: JSON.stringify([current.owner?.generation?.toString(), current.node?.apiVersion,
          selected?.backendId, selected?.targetId, selected?.createdAt?.seconds.toString(), selected?.createdAt?.nanos,
          joined && [joined.homeServerId, joined.homeProfileId, joined.homeOrigin, joined.joined?.joinId],
          current.status === "revoked" || current.status === "unpaired" ? current.status : ""]),
        runtimeGeneration: selected?.nativeBinding?.runtimeGeneration,
        localBack: !!selected && !joined && !queueEditRef.current && current.status !== "revoked" && current.status !== "unpaired" };
    },
    prepare: async (current, intent) => {
      if (!current()) return;
      if (intent.kind === "session" && intent.searchMatch !== undefined && client.state.selectedId === intent.sessionId
        && client.state.taskSource?.kind !== "joined") return;
      const identity = draftIdentityRef.current;
      const editing = queueEditRef.current;
      if (editing) {
        await client.cancelQueueEdit(editing.lease);
        if (!current()) return;
        if (queueEditRef.current && queueEditRef.current !== editing) { taskHomeNavigator.retire(); return; }
        if (queueEditRef.current === editing) {
          queueEditRef.current = undefined;
          setQueueEdit(undefined);
          composerDraftRef.current = editing.stashedDraft;
          setDraft(editing.stashedDraft);
          setComposerSelection({ start: editing.stashedDraft.text.length, end: editing.stashedDraft.text.length });
        }
      }
      if (identity) await mobileComposerDrafts.flush(identity);
      if (!current()) return;
      await mobileNewTaskDrafts.flush();
    },
    execute: async (intent, sourceCurrent) => {
      if (!sourceCurrent() || (intent.kind === "new-task" && !canOpenMobileNewTask(client.state))) return;
      setLocalError("");
      if (client.state.taskSource?.kind === "joined" && ["new-task", "incoming-share", "home", "page"].includes(intent.kind)) {
        await client.select();
        if (!taskMountedRef.current || AppState.currentState !== "active") return;
      }
      if (intent.kind === "session") {
        const generation = client.state.owner?.generation;
        const match = currentHomeSearchMatch(client.state, intent);
        const focusCurrent = intent.searchMatch !== undefined && client.state.selectedId === intent.sessionId && client.state.taskSource?.kind !== "joined";
        if (focusCurrent && match === undefined) return;
        if (!focusCurrent) await client.select(intent.sessionId);
        if (!sourceCurrent() || client.state.selectedId !== intent.sessionId) return;
        if (match !== undefined) setReplyQuoteFocus(undefined);
        homeNavigation?.onNavigated?.(client.state.owner?.generation === generation ? match : undefined);
      } else if (intent.kind === "new-task") { homeNavigation?.onNavigated?.(); onNew(); }
      else if (intent.kind === "incoming-share") { homeNavigation?.onNavigated?.(); (homeNavigation?.onOpenShare ?? onNew)(); }
      else if (intent.kind === "home") {
        // Leave the editor intact on a failed draft save. A successful Back
        // retires both the WebView's focus request and native text input.
        composerInputRef.current?.blur();
        Keyboard.dismiss();
        homeNavigation?.onNavigated?.();
        onBack();
      }
      else if (intent.kind === "menu") (homeNavigation?.onMenu ?? onHome)();
      else if (intent.kind === "conversation") { if (intent.action()) homeNavigation?.onNavigated?.(); }
      else if (intent.kind === "page") { homeNavigation?.onNavigated?.(); intent.action(); }
      else {
        if (homeLayout.mode === "narrow") onHome();
        else if (homeLayout.mode === "drawer") setDrawerOpen(true);
        if (homeNavigation) homeNavigation.onSearchFocus();
        else setFallbackHomeSearchFocus((value) => value + 1);
      }
    }
  };
  const requestTaskHomeNavigation = (intent: MobileHomeNavigationIntent, modal: boolean, deferred = false): (() => Promise<void>) | undefined => {
    if (mobileHomeSourceKey(state) !== mobileHomeSourceKey(client.state) || state.selectedId !== client.state.selectedId) return undefined;
    if (deferred) return taskHomeNavigator.defer(intent);
    taskHomeNavigator.request(intent, modal);
    return undefined;
  };
  useEffect(() => homeNavigation?.registerNavigation?.((intent, deferred) => requestTaskHomeNavigation(intent, drawerMountedRef.current, deferred)),
    [homeNavigation?.registerNavigation, taskHomeNavigator, state.activeProfileId, state.selectedId, mobileHomeSourceKey(state)]);
  const renderTaskHome = (host: "drawer" | "persistent"): ReactNode => <SessionsScreen colors={colors} state={state} locale={locale}
    incomingShare={homeNavigation?.incomingShare ?? { supported: false, busy: false }}
    onOpenShare={homeNavigation?.onOpenShare ?? onNew} onNew={onNew} onSelect={() => undefined}
    onMenu={homeNavigation?.onMenu ?? onHome} menuButtonRef={homeNavigation?.menuButtonRef ?? fallbackHomeMenuRef}
    searchFocusRequest={homeNavigation?.searchFocusRequest ?? fallbackHomeSearchFocus}
    viewState={homeNavigation?.viewState ?? localHomeView} onViewStateChange={homeNavigation?.onViewStateChange ?? setLocalHomeView}
    scrollOffsets={homeNavigation?.scrollOffsets ?? localHomeScrollOffsets.current}
    currentSessionId={state.taskSource?.kind === "joined" ? undefined : state.selectedId} host={host} foreground={AppState.currentState === "active" && (host !== "drawer" || drawerOpen)}
    newTaskInSystemBar={newTaskInSystemBar}
    onPartners={homeNavigation?.onPartners}
    runNavigation={(intent) => { requestTaskHomeNavigation(intent, host === "drawer"); }} />;
  const renderTimelineImage = (item: TimelineRow, image: NonNullable<TimelineRow["images"]>[number], index: number): ReactNode => <MobileTimelineImage key={image.pageId} client={client} page={image}
            eventId={image.sourceEventId ?? item.eventId} ownerKey={client.timelineImagePreviewOwnerKey()}
            eligible={visibleTimelineRows?.has(item.id) === true && client.timelineImagePreviewOwnerKey() !== undefined && !drawerOpen && !messageActionsVisible && !taskActionsVisible
              && !interactionVisible && !contextVisible && imageGallery.view === undefined && imageEditorLease === undefined && photoLibraryLease === undefined}
            viewportRef={timelineViewportRef} viewportPulse={imageViewportPulse} maximumWidth={Math.max(1, homeLayout.detailWidth - 64)}
            colors={colors} locale={locale} openLabel={mobileMessage(locale, "task.openImage", { index: index + 1, count: (item.images?.length ?? 1), name: image.title })}
            disabled={galleryOpening || imageGallery.view !== undefined || !client.timelineImagePreviewOwnerKey() || attachmentBusy || voice.busy}
            onOpen={() => openTimelineImage(item, image)} />;
  const renderTimelineArtifact = (artifact: NonNullable<TimelineRow["artifacts"]>[number]): ReactNode => {
            const disabled = state.timelinePreview !== undefined || galleryOpening || imageGallery.view !== undefined
              || state.status !== "connected" || state.busy || attachmentBusy || voice.busy || fileShareBusy;
            const detail = <>
              <Text style={styles.messageImageGlyph}>{artifact.previewKind === "pdf" ? "▤"
                : artifact.previewKind === "model" ? "⬡" : artifact.previewKind === "media" ? "▶" : "◆"}</Text>
              <View style={styles.fill}>
                <Text style={[styles.label, { color: colors.ink }]} numberOfLines={1}>{artifact.title}</Text>
                <Text style={[styles.caption, { color: colors.muted }]} numberOfLines={1}>
                  {artifact.mediaType} · {formatByteSize(artifact.byteSize)}
                </Text>
              </View>
              <Text style={[styles.caption, { color: artifact.previewKind ? colors.accent : colors.muted }]}>
                {mobileMessage(locale, artifact.previewKind ? "common.open" : "task.fileFallback")}
              </Text>
            </>;
            return <View key={artifact.artifactId} style={styles.fileActionRow}>
              {artifact.previewKind ? <Pressable accessibilityRole="button"
                accessibilityLabel={mobileMessage(locale, "task.openFile", { name: artifact.title, type: artifact.mediaType })}
                accessibilityHint={mobileMessage(locale, "task.openFileHint")}
                disabled={disabled} onPress={() => openTimelineArtifact(artifact)}
                style={[styles.messageImageTile, styles.fileRowMain,
                  { borderColor: colors.border, backgroundColor: colors.background }, disabled && styles.disabled]}>
                {detail}
              </Pressable> : <View accessible accessibilityLabel={`${artifact.title}, ${artifact.mediaType}`}
                style={[styles.messageImageTile, styles.fileRowMain,
                  { borderColor: colors.border, backgroundColor: colors.background }, disabled && styles.disabled]}>
                {detail}
              </View>}
              <Action label={mobileMessage(locale, fileShareBusy ? "image.sharing" : "common.share")}
                accessibilityLabel={mobileMessage(locale, "task.shareFile", { name: artifact.title })} compact colors={colors} disabled={disabled}
                onPress={() => shareTimelineArtifact(artifact)} />
            </View>;

  };
  const renderDelegatedCard = (entry: MobileDelegatedEntry): ReactElement | undefined => delegatedControls
    ? <MobileDelegatedTaskCard key={entry.key} entry={entry} entries={delegatedEntries} readClient={client}
      controls={delegatedControls} colors={colors} locale={locale} enabled={state.status === "connected"} />
    : undefined;
  const sendRichAnswer = richAnswerSurface === undefined ? undefined : async (text: string, receiptKey: string) => {
    const isViewCurrent = () => taskMountedRef.current && AppState.currentState === "active"
      && richAnswerSurfaceRef.current === richAnswerSurface && client.state.taskSource === state.taskSource;
    if (!isViewCurrent()) return false;
    return client.sendRichAnswer(richAnswerSurface.sourceKey, text, receiptKey, isViewCurrent);
  };
  const renderTimelineItem = (item: MobileWorkItem<TimelineRow>, focused: boolean, compactThinking = false): ReactElement => {
    if (isWorkGroup(item)) return <MobileWorkGroupCard blockKey={item.id} ownerKey={blockOwnerKey} streaming={item.streaming}
      enabled={state.status === "connected" || state.status === "offline"}
      thinkingPreview={state.status === "connected" && state.window === undefined ? mobilePiWorkThinkingPreview(item) : undefined}
      colors={colors} locale={locale}>
      {item.children.map((child) => <Fragment key={child.id}>{renderTimelineItem(child, focused, true)}</Fragment>)}
    </MobileWorkGroupCard>;
    if (item.pendingSend && state.activeProfileId) {
      const record = item.pendingSend.outboxId ? localOutbox.find(record => record.id === item.pendingSend!.outboxId) : undefined;
      return <MobilePendingSendBubble ownerKey={JSON.stringify([blockOwnerKey, item.operationId, item.id])}
        progress={item.pendingSend} colors={colors} locale={locale} files={mobileAttachmentFiles} profileId={state.activeProfileId}>
        {record && record.state !== "accepted" ? <View style={styles.queueActions}>
          {record.state === "confirming" || record.attempted && record.failureKind !== "rejected" ? <>
            <Action label={mobileMessage(locale, "receipt.check")} colors={colors} compact
              disabled={state.status !== "connected" || state.busy} onPress={() => void (record.state === "confirming" ? client.reconcile() : client.checkTaskOutbox(record.id)).catch(error => setLocalError(errorText(error)))} />
            {record.state === "failed" && record.failureKind === "not-admitted" && <Action label={mobileMessage(locale, "common.retry")} colors={colors} compact
              disabled={state.status !== "connected" || state.busy || voice.busy || attachmentBusy || queueEdit !== undefined}
              onPress={() => void client.retryTaskOutbox(record.id).catch(error => setLocalError(errorText(error)))} />}
          </> : <>
            {record.state === "failed" && <Action label={mobileMessage(locale, "common.retry")} colors={colors} compact disabled={state.busy || voice.busy || attachmentBusy || queueEdit !== undefined}
              onPress={() => void client.retryTaskOutbox(record.id).catch(error => setLocalError(errorText(error)))} />}
            {(record.state === "queued" || record.state === "failed") && <Action label={mobileMessage(locale, "common.edit")} colors={colors} compact disabled={state.busy || voice.busy || attachmentBusy || queueEdit !== undefined}
              onPress={() => void client.editTaskOutbox(record.id).catch(error => setLocalError(errorText(error)))} />}
            {record.state !== "restoring" && <Action label={mobileMessage(locale, "common.remove")} colors={colors} compact disabled={state.busy || voice.busy || attachmentBusy}
              onPress={() => confirmCancelTaskOutbox(record)} />}
          </>}
        </View> : item.pendingSend.phase === "unknown" ? <Action label={mobileMessage(locale, "receipt.check")} colors={colors} compact disabled={state.status !== "connected" || state.busy}
          onPress={() => void client.reconcile().catch(error => setLocalError(errorText(error)))} /> : item.pendingSend.phase === "failed" ? <View style={styles.queueActions}>
          <Action label={mobileMessage(locale, "common.edit")} colors={colors} compact onPress={() => composerInputRef.current?.focus()} />
          <Action label={mobileMessage(locale, "common.close")} colors={colors} compact onPress={() => confirmDismissOptimisticUserRow(state.selectedId!, item.operationId!)} />
        </View> : undefined}
      </MobilePendingSendBubble>;
    }
    if (item.plan) return <View style={[styles.message, { backgroundColor: colors.surface, borderColor: colors.border }]}>
      <MobilePlanCard plan={item.plan} ownerKey={blockOwnerKey} colors={colors} locale={locale}
        enabled={state.status === "connected" || state.status === "offline"} />
      <View pointerEvents={conversationShare.active ? "none" : "auto"} style={styles.messageActions}>
        <Pressable accessibilityRole="button" accessibilityLabel={mobileMessage(locale, "task.viewContextFor", { name: item.label })}
          disabled={state.historyBusy || state.status !== "connected"}
          onPress={() => { setLocalError(""); void client.around(item.eventId).catch((error) => setLocalError(errorText(error))); }}
          style={styles.inlineTouchAction}>
          <Text style={[styles.caption, { color: colors.accent }]}>{mobileMessage(locale, "task.viewContext")}</Text>
        </Pressable>
      </View>
    </View>;
        const delegatedCards = delegatedAffinity.byEventId.get(item.eventId) ?? [];
        const taskReceipt = item.partnerTaskReceipt;
        const importBoundary = item.externalHistoryImportBoundary && sessionImportBoundaryCopy(locale, item.externalHistoryImportBoundary);
        const receiptChild = taskReceipt?.taskSessionId;
        const taskSource = state.taskSource?.kind !== "joined" && !item.collaboration && !item.partnerPrivateOrigin
          && !item.automationOrigin && !item.internalInput ? item.taskMessageOrigin : undefined;
        const pairedSource = taskSource?.senderDeviceId ? readTaskMessageSource(taskSource) : undefined;
        const receipt = taskSource?.dispatchReceipt || taskSource?.groupReply ? readTaskMessageSource(taskSource) : undefined;
        const sourceName = taskSource?.senderPartnerName?.trim() || taskSource?.senderSessionTitle?.trim();
        const sourceLabel = receipt ? taskMessageSourceLabel(receipt, locale === "zh-CN")
          : taskSource && (sourceName ? mobileMessage(locale, taskSource.senderPartnerName?.trim()
          ? "task.messageSourcePartner" : "task.messageSourceNamed", { name: sourceName }) : mobileMessage(locale, "task.messageSource"));
        const delegatedOnly = delegatedCards.length > 0 && item.tool === undefined;
        const hasInlineCard = delegatedOnly || !!item.collaboration;
        const quoteSource = item.replyQuote ? latestObservedRows.find(row => row.id === item.replyQuote!.messageId && ['user', 'assistant'].includes(row.kind)) : undefined;
        const quoteSourceText = quoteSource ? buildMobileMessageCopyText(quoteSource, locale).replace(/\s+/gu, ' ').trim() : item.replyQuote?.excerpt;
        const replyQuoteText = quoteSourceText && quoteSourceText.length > 280 ? quoteSourceText.slice(0, 279) + '…' : quoteSourceText;
        const linked = item.optimistic !== true && messageFocusHighlight === messageFocusKey && activeMessageFocus !== undefined
          && mobileNativeIntentMessageMatches(activeMessageFocus, item);
        const markdownOwnerKey = `${taskDraftProfileId}/${state.selectedId}/${session?.nativeBinding?.runtimeGeneration}/${item.id}`;
        const quoteAction = nativeMessageQuoteAction(item);
        const diagramAttachmentOwner = item.kind === "assistant" && item.completed && !item.optimistic
          && state.status === "connected" && attachmentControls?.policy.images === true ? attachmentControls.surfaceOwnerKey : undefined;
        const annotateDiagram = diagramAttachmentOwner === undefined ? undefined : (image: MobileImageOutputSource) => {
          openMessageImageGallery(signal => client.openMarkdownDiagramGallery({ messageId: item.id, eventId: item.eventId,
            attachmentOwnerKey: diagramAttachmentOwner, sourceLabel: mobileMessage(locale, "markdown.diagram") }, image, signal));
        };
        const letterLabel = partnerIdentity.partner && item.kind === "user" && taskSource && !taskSource.groupReply && !pairedSource?.groupReplyUnavailable
          ? (pairedSource ? pairedTaskMessageLabel(pairedSource, locale === "zh-CN") : sourceLabel) : undefined;
        const openLabel = letterLabel ? mobileMessage(locale, "partnerOutputs.openSource") : sourceLabel;
        const localSender = taskSource && !taskSource.groupReply && !taskSource.senderDeviceId && taskSource.senderSessionId !== state.selectedId
          && state.owner?.sessions.find(candidate => candidate.sessionId === taskSource.senderSessionId);
        const sourceLink = localSender && openLabel ? <Pressable accessibilityRole="button" accessibilityLabel={openLabel}
          disabled={state.status !== "connected" || state.busy || attachmentBusy || voice.busy || navigationBusy}
          onPress={() => {
            if (client.state.taskSource?.kind === "joined" || !client.state.owner?.sessions.includes(localSender)) return;
            requestTaskHomeNavigation({ kind: "session", sessionId: localSender.sessionId }, drawerMountedRef.current);
          }}
          style={styles.inlineTouchAction}>
          <Text style={[styles.caption, { color: colors.accent }]}>{openLabel}</Text>
        </Pressable> : !letterLabel && !pairedSource && sourceLabel
          ? <Text style={[styles.caption, { color: colors.muted }]}>{sourceLabel}</Text> : null;
        const userContent = item.kind === "user" && <MobileUserMessageContent ownerKey={`${blockOwnerKey}/${item.id}`} text={item.text}
            quoteAction={quoteAction} formatExpandedCode={!item.optimistic}
            automation={item.automationOrigin !== undefined} selectable={!item.optimistic} colors={colors} locale={locale} />;
        const messageActions = !delegatedOnly && !item.optimistic && !conversationShare.active && <View style={styles.messageActions}>
          <Pressable accessibilityRole="button" accessibilityLabel={mobileMessage(locale, "task.viewContextFor", { name: item.label })}
            disabled={state.historyBusy || state.status !== "connected"}
            onPress={() => { setLocalError(""); void client.around(item.eventId).catch((error) => setLocalError(errorText(error))); }}
            style={styles.inlineTouchAction}>
            <Text style={[styles.caption, { color: colors.accent }]}>{mobileMessage(locale, "task.viewContext")}</Text>
          </Pressable>
           {buildMobileMessageActions(item, { canDelete: client.canDeleteMessage(item.eventId), locale, copyDisabled: copyBusy }).length > 0
            && <Pressable accessibilityRole="button" accessibilityLabel={mobileMessage(locale, "task.moreFor", { name: item.label })}
              disabled={(state.status !== "connected" && state.status !== "offline")
                || (state.status === "connected" && voice.busy)}
              onPress={() => openMessageActions(item)}
              style={[styles.inlineTouchAction,
                ((state.status !== "connected" && state.status !== "offline")
                  || (state.status === "connected" && voice.busy)) && styles.disabled]}>
              <Text style={[styles.caption, { color: (state.status !== "connected" && state.status !== "offline")
                || (state.status === "connected" && voice.busy) ? colors.muted : colors.accent }]}>{mobileMessage(locale, "common.more")}</Text>
            </Pressable>}
        </View>;
        return <View accessibilityLiveRegion={linked ? "polite" : undefined}
          {...conversationShare.rowTouchHandlers(item)}
          collapsable={false} ref={(view) => {
            if (view && mobileMessageShareable(item)) screenshotMessageViewsRef.current.set(item.id, view);
            else screenshotMessageViewsRef.current.delete(item.id);
          }}
          style={[styles.message, partnerIdentity.partner && item.kind === "assistant" && styles.partnerReply,
            linked && !hasInlineCard && styles.messageFocused,
            { backgroundColor: linked ? colors.wallpaper?.raisedBrand ?? colors.brandBackground
                : item.kind === "user" ? colors.wallpaper?.raisedSurface ?? colors.surface : colors.surface,
              borderColor: linked ? colors.accent : colors.border },
            partnerIdentity.partner && item.kind === "assistant" && !linked && (
              colors.canvas
                ? { backgroundColor: colors.surface, padding: 12, borderRadius: mobileRadius.control }
                : { backgroundColor: "transparent" }
            ),
            hasInlineCard && styles.inlineCardMessage]}>
        {linked && <Text style={[styles.caption, { color: colors.accent }]}>
          {mobileMessage(locale, "intent.linkedMessage", { label: item.label })}
        </Text>}
        {!delegatedOnly && !item.collaboration && (!partnerIdentity.partner || item.kind !== "user" && item.kind !== "assistant" || item.optimistic) && <View style={styles.statusTitle}>
          <Text style={[styles.caption, { color: colors.muted }]}>{item.objectiveLifecycle
            ? mobileMessage(locale, item.objectiveLifecycle.status ? `objective.${item.objectiveLifecycle.status}` : "objective.clear")
            : taskReceipt ? `${partnerSessionTaskReceiptLabel(locale, taskReceipt.status)} · #${taskReceipt.execution}`
            : item.runtimeHandoff ? handoffMessages(locale).changed : importBoundary?.title ?? item.label}{item.runtimeHandoff?.resumed ? ` · ${handoffMessages(locale).resumed}` : ""}{item.optimistic
            ? ` · ${mobileMessage(locale, "common.sending")}` : ""}</Text>
          {item.optimistic && <ActivityIndicator size="small" color={colors.accent} />}
          {conversationShare.active && mobileMessageShareable(item) && <Pressable accessibilityRole="checkbox"
            accessibilityLabel={mobileMessage(locale, "share.selectMessage")}
            accessibilityState={{ checked: conversationShare.selectedIds.includes(item.id), disabled: conversationShare.busy }}
            disabled={conversationShare.busy} onPress={() => conversationShare.toggle(item.id)}
            style={styles.inlineTouchAction}>
            <Text style={[styles.label, { color: colors.accent }]}>{conversationShare.selectedIds.includes(item.id) ? "☑" : "☐"}</Text>
          </Pressable>}
        </View>}
        <View pointerEvents={conversationShare.active ? "none" : "auto"}>
        {item.runtimeHandoff && <MobileRuntimeHandoff eventId={item.eventId} locale={locale} colors={colors}
          client={client} metrics={item.runtimeHandoff.metrics} interactive={!conversationShare.active} onInspect={inspectTimelineHandoff} />}
        {item.automationOrigin && <Text numberOfLines={1} style={[styles.caption, { color: colors.muted }]}
          testID="message.automationOrigin">{item.automationOrigin.scheduleName
            ? mobileMessage(locale, "task.automationSourceNamed", { name: item.automationOrigin.scheduleName })
            : mobileMessage(locale, "task.automationSource")}</Text>}
        {pairedSource && !letterLabel && <Text style={[styles.caption, { color: colors.muted }]}>
          {pairedTaskMessageLabel(pairedSource, locale === "zh-CN")}
        </Text>}
        {!letterLabel && sourceLink}
        {partnerIdentity.partner && item.partnerPrivateOrigin && item.kind === "assistant" && <Text style={[styles.caption, { color: colors.muted }]}>
          {mobileMessage(locale, "partnerConversation.privateReply")}
        </Text>}
        {partnerIdentity.partner && item.todoQuote && <View style={[styles.queueCard, { borderColor: colors.border, backgroundColor: colors.surface }]}>
          <Text style={{ color: colors.muted }}>{locale === 'zh-CN' ? '待办' : 'Affair'}</Text><Text style={{ color: colors.ink }}>{item.todoQuote.title}</Text>
        </View>}
        {partnerIdentity.partner && quoteDisplay.visible && item.replyQuote && <Pressable accessibilityRole="button" onPress={() => {
          const quote = item.replyQuote!, ownerKey = client.taskHeaderSourceKey(), sessionId = state.selectedId;
          if (!ownerKey || !sessionId || quote.generation !== session?.nativeBinding?.runtimeGeneration.toString()) return;
          void client.around(quote.eventId).then(() => { if (taskMountedRef.current && client.taskHeaderSourceKey() === ownerKey && client.state.selectedId === sessionId)
            setReplyQuoteFocus({ ownerKey, generation: quote.generation, focus: { requestId: Date.now(), sessionId, messageId: quote.messageId, messageEventId: quote.eventId } });
          }).catch(failure => { if (taskMountedRef.current && client.taskHeaderSourceKey() === ownerKey) setLocalError(errorText(failure)); });
        }} style={[styles.queueCard, { backgroundColor: colors.surface, borderColor: colors.border }]}>
          <Text style={[styles.caption, { color: colors.muted }]}>{item.replyQuote.role === 'assistant' ? partnerIdentity.partner.displayName : locale === 'zh-CN' ? '你' : 'You'}</Text>
          <Text style={[styles.body, { color: colors.ink }]}>{replyQuoteText || (locale === 'zh-CN' ? '仅附件消息' : 'Attachment-only message')}</Text>
        </Pressable>}
        {item.assistantPresentationCard && <MobileExtensionCard card={item.assistantPresentationCard} colors={colors} locale={locale}
          enabled={false} readOnly />}
        {item.collaboration ? <MobileCollaborationMessageCard message={item.collaboration} blockKey={item.id} ownerKey={blockOwnerKey}
          colors={colors} locale={locale} enabled={state.status === "connected" || state.status === "offline"}
          canOpen={state.status === "connected" && !!collaborationApi && !state.busy && !voice.busy && !attachmentBusy && !navigationBusy}
          onOpen={async (origin, signal) => {
            if (!collaborationApi) return;
            const target = await collaborationApi.resolveReport(origin, signal); signal.throwIfAborted();
            if (!taskMountedRef.current || client.taskCollaborationApi()?.ownerKey !== collaborationApi.ownerKey) return;
            requestTaskHomeNavigation({ kind: "session", sessionId: target }, drawerMountedRef.current);
          }} /> : delegatedOnly ? undefined : taskReceipt ? <View style={styles.field}>
          <Text style={[styles.label, { color: colors.ink }]}>{taskReceipt.title}</Text>
          {item.text !== "" && <Text selectable style={[styles.body, { color: colors.ink }]}>{item.text}</Text>}
          {receiptChild && state.taskSource?.kind !== "joined" && state.owner?.sessions.some(candidate => candidate.sessionId === receiptChild)
            && <Action label={partnerSessionTaskMessages(locale).open} colors={colors} compact
              disabled={state.status !== "connected" || state.busy || voice.busy || attachmentBusy || navigationBusy}
              onPress={() => { requestTaskHomeNavigation({ kind: "session", sessionId: receiptChild }, drawerMountedRef.current); }} />}
        </View> : item.extensionCard ? <MobileExtensionCard card={item.extensionCard} colors={colors} locale={locale} onShortcut={taskShortcuts.launch}
            enabled={state.status === "connected" && !conversationShare.active} readOnly={state.taskSource?.kind === "joined"} /> : item.mcpApp ? <MobileMcpAppCard card={item.mcpApp} colors={colors} locale={locale}
            visible={focused || visibleTimelineRows?.has(item.id) === true}
            enabled={state.status === "connected" && !conversationShare.active} readOnly={state.taskSource?.kind === "joined"} /> : item.messageParts ? item.messageParts.map((part) => {
          if (part.kind === "thinking") return <MobileThinkingCard key={part.thinking.key} thinking={part.thinking}
            ownerKey={blockOwnerKey} colors={colors} locale={locale} enabled={state.status === "connected" || state.status === "offline"}
            compact={compactThinking} />;
          if (part.kind === "image") return renderTimelineImage(item, part.image,
            item.images?.findIndex((image) => image.pageId === part.image.pageId) ?? 0);
          if (part.kind === "artifact") return renderTimelineArtifact(part.artifact);
          return <MobileMarkdownMessage key={`${markdownOwnerKey}/part/${part.contentIndex}`} text={part.text}
            colors={colors} locale={locale} ownerKey={`${markdownOwnerKey}/part/${part.contentIndex}`}
            quoteAction={quoteAction} tableCopyEnabled={!conversationShare.active}
            answerStateKey={JSON.stringify([client.answerStateOwnerKey(), item.id, part.contentIndex])} streaming={!item.completed && !item.samplingInterrupted}
            onSendRichAnswer={item.kind === "assistant" ? sendRichAnswer : undefined}
            resourceText={item.text}
            resourceClient={client} messageId={item.id}
            resourceOwnerKey={item.completed && !item.optimistic ? client.markdownResourceOwnerKey() : undefined}
            onOpenImage={openMarkdownImage} onOpenPath={openMarkdownPath} onRetryPath={retryMarkdownPath} onAnnotateDiagram={annotateDiagram} />;
        }) : item.tool ? <MobileToolCallCard key={markdownOwnerKey} call={item.tool} ownerKey={markdownOwnerKey} colors={colors} locale={locale}
          enabled={state.status === "connected" || state.status === "offline"} />
          : item.kind === "assistant" ? <MobileMarkdownMessage key={markdownOwnerKey} text={item.text} colors={colors} locale={locale}
          quoteAction={quoteAction} tableCopyEnabled={!conversationShare.active}
          answerStateKey={JSON.stringify([client.answerStateOwnerKey(), item.id])} streaming={!item.completed && !item.samplingInterrupted}
          onSendRichAnswer={sendRichAnswer}
          ownerKey={markdownOwnerKey} resourceClient={client} messageId={item.id}
          resourceOwnerKey={item.completed && !item.optimistic ? client.markdownResourceOwnerKey() : undefined}
          onOpenImage={openMarkdownImage} onOpenPath={openMarkdownPath} onRetryPath={retryMarkdownPath} onAnnotateDiagram={annotateDiagram} />
          : item.kind === "user" ? (letterLabel ? <MobileTaskLetter
            key={JSON.stringify([blockOwnerKey, partnerIdentity.partner?.partnerId, item.id, item.eventId,
              taskSource?.senderSessionId, taskSource?.senderDeviceId])}
            label={letterLabel} body={item.text} colors={colors}>
            {userContent}
            {sourceLink}
            {messageActions}
          </MobileTaskLetter> : userContent)
          : item.planReview ? <View style={styles.field}>
            <Text style={[styles.label, { color: colors.ink }]}>{mobilePlanDecisionLabel(item.planReview.decision, locale)}</Text>
            {item.planReview.feedback !== "" && <Text selectable style={[styles.body, { color: colors.ink }]}>{item.planReview.feedback}</Text>}
            {item.planReview.summary !== "" && <Text selectable style={[styles.caption, { color: colors.muted }]}>{item.planReview.summary}</Text>}
          </View>
          : item.objectiveLifecycle ? <View style={styles.field}>
            {item.text !== "" && <Text selectable style={[styles.body, { color: colors.ink }]}>{item.text}</Text>}
            <Text style={[styles.caption, { color: colors.muted }]}>{mobileMessage(locale, "objective.progress", {
              turns: item.objectiveLifecycle.turns, tokens: formatMobileObjectiveTokens(item.objectiveLifecycle.tokens)
            })}</Text>
          </View> : importBoundary ? importBoundary.detail && <Text style={[styles.caption, { color: colors.muted }]}>{importBoundary.detail}</Text>
          : <Text selectable={!item.optimistic} style={[styles.body, { color: colors.ink }]}>{partnerIdentity.partner && item.runStopped
            ? mobileMessage(locale, "partnerConversation.stopped") : item.text}</Text>}
        {item.samplingInterrupted && <Text style={[styles.caption, { color: colors.muted }]}>{mobileMessage(locale, "task.samplingInterrupted")}</Text>}
        {!conversationShare.active && <MobileMessageRunFacts row={item} locale={locale} colors={colors} />}
        {!conversationShare.active && item.kind === "assistant" && !delegatedOnly && workerDispatches && workerDispatches.rows.has(item.id)
          && <MobileWorkerDispatchFooter key={JSON.stringify([workerDispatches.owner, item.id])} api={workerDispatches.api}
            rows={workerDispatches.rows.get(item.id)!} colors={colors} zh={locale === "zh-CN"}
            disabled={state.busy || voice.busy || attachmentBusy || navigationBusy}
            onOpen={sessionId => {
              if (!taskMountedRef.current || client.taskCollaborationApi()?.ownerKey !== workerDispatches.owner) return;
              requestTaskHomeNavigation({ kind: "session", sessionId }, drawerMountedRef.current);
            }} />}
        {delegatedCards.map(renderDelegatedCard)}
        {partnerRead.ready && partnerIdentity.partner && item.kind === "assistant" && item.completed && item.assistantBodyPresent === true
          && !item.partnerPrivateOrigin && <MobilePartnerLearningFooter feedback={item.learning} locale={locale} color={colors.muted}
            disabled={state.status !== "connected" || !partnerProfileTransport || conversationShare.active}
            onOpen={destination => openPartnerLearningSettings(item, destination)} />}
        {item.partnerPrivatePreview && <MobilePartnerPrivateTrace preview={item.partnerPrivatePreview}
          direction={item.kind === "activity" && item.partnerPrivateOrigin?.senderPartnerId === item.partnerPrivatePreview.targetPartnerId
            && item.partnerPrivateOrigin.recipientPartnerId === partnerIdentity.partner?.partnerId ? "received" : "sent"}
          peer={privatePeers.peers.get(item.partnerPrivatePreview.targetPartnerId)} colors={colors} locale={locale}
          disabled={state.status !== "connected" || state.selectedId === undefined}
          onOpen={onOpenPartnerThread} />}
        {!item.messageParts && item.images && item.images.length > 0 && <View accessibilityLabel={`${item.label} · ${mobileMessage(locale, "task.images", { count: item.images.length })}`} style={styles.messageImages}>
          {item.images.map((image, index) => renderTimelineImage(item, image, index))}
        </View>}
        {!item.messageParts && item.artifacts && item.artifacts.length > 0 && <View accessibilityLabel={`${item.label} · ${mobileMessage(locale, "task.filesCount", { count: item.artifacts.length })}`} style={styles.messageImages}>
          {item.artifacts.map((artifact) => renderTimelineArtifact(artifact))}
        </View>}
        {item.kind === "assistant" && item.memoryRunId && !delegatedOnly && (() => {
          const loaded = readsForMessage(item);
          return loaded && <MobileMemoryReadsFooter key={JSON.stringify([loaded.owner, item.memoryRunId])}
            loaded={loaded} runId={item.memoryRunId} colors={colors} locale={locale} />;
        })()}
        {!letterLabel && messageActions}
        </View>
      </View>;
  };
  const readingSurface = colors.canvas ? { backgroundColor: colors.surface } : undefined;
  return <View style={[styles.fill, { flexDirection: "row",
    paddingLeft: Math.max(0, adaptiveWindow.insets.left - safeArea.left),
    paddingRight: Math.max(0, adaptiveWindow.insets.right - safeArea.right),
    paddingTop: Math.max(0, adaptiveWindow.insets.top - safeArea.top),
    paddingBottom: Math.max(0, adaptiveWindow.insets.bottom - safeArea.bottom)
  }]} testID={`task.navigation.${homeLayout.mode}`}>
    {homeLayout.mode === "persistent" && <View key="home-column" testID="task.home-column"
      style={{ width: homeLayout.sidebarWidth, borderRightWidth: StyleSheet.hairlineWidth, borderColor: colors.border }}>
      {!drawerMounted && !drawerOpen && renderTaskHome("persistent")}
    </View>}
    {homeLayout.sidebarGap > 0 && <View testID="task.system-division" pointerEvents="none"
      accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ width: homeLayout.sidebarGap }} />}
    <View key="task-detail" style={styles.fill} testID="task.detail">
    <MobileKeyboardAvoidingView style={styles.fill} keyboard={keyboard} consumedBottomInset={consumedBottomInset}
      behavior={Platform.OS === "android" ? "height" : undefined}
      accessibilityElementsHidden={drawerMounted} importantForAccessibility={drawerMounted ? "no-hide-descendants" : "auto"}>
    <MobileTaskHeader key={headerNavigationKey} commandOwner={headerCommandOwner}
      title={partnerRead.partner?.displayName ?? (partnerRead.ready ? session?.displayName || mobileMessage(locale, "task.titleFallback")
        : mobileMessage(locale, "task.loading"))}
      identity={partnerRead.partner ? { mark: <MobilePartnerAvatar preset={partnerRead.partner.avatar} partner={partnerRead.partner} colors={colors} size={32} />,
        label: partnerRead.partner.displayName, settingsLabel: mobileMessage(locale, "partnerProfile.open", { name: partnerRead.partner.displayName }),
        disabled: !partnerProfileTransport || state.busy || attachmentBusy || voice.busy,
        onOpen: openRuntimeControls } : undefined}
      shortcutScope={headerSourceKey}
      titleAccessory={<MobileTaskTagDots tags={session?.taskTags} locale={locale} maximum={7} dark={colors.dark} />}
      subtitle={session ? sessionState(session.state, locale) : mobileMessage(locale, "task.loading")}
      navigationLabel={onTaskLinkBack ? mobileMessage(locale, "task.backToPreviousTask")
        : mobileMessage(locale, "common.backTo", { label: mobileMessage(locale, "common.tasks") })}
      navigationBusy={navigationBusy}
      onNavigate={onTaskLinkBack ?? (() => { requestTaskHomeNavigation({ kind: "home" }, drawerMounted); })}
      persistentNavigation={homeLayout.mode === "persistent"}
      drawerMounted={drawerMounted}
      pinned={session?.pinned}
      syncing={state.status === "connecting" || state.historyBusy}
      notice={mobileTaskHeaderNotice({ status: state.status, session, pendingCount: queueItems.length + unsentOutbox.length, role: headerRole.role,
        queueControls: state.detail?.queueControls ?? [], locale })}
      detailsOnly={headerRole.role === "worker"}
      primaryActionsReady={headerRole.role !== undefined}
      selection={conversationShare.active ? { allSelected: conversationShare.allSelected, busy: conversationShare.busy,
        onToggleAll: conversationShare.toggleAll } : undefined}
      quickSwitch={homeLayout.mode === "drawer" ? { label: mobileMessage(locale, "task.openList"), ref: drawerMenuRef,
        onOpen: () => { if (!taskHomeNavigator.busy) setDrawerOpen(true); } } : undefined}
      disabled={session === undefined} colors={colors} locale={locale} onMenuVisibilityChange={setTaskActionsVisible}
      menuHeader={usageProvider && <MobileAccountUsageSummary capacity={usageModelSource?.kind === ModelSourceKind.LOCAL ? "task" : undefined}
        snapshot={taskAccountUsage.snapshots[mobileUsageProviderKey(usageProvider)]}
        reset={mobileAccountResetControls(providerUsageTransport, usageProvider.backendId, usageProvider.providerId, runtimeControls?.currentModel?.route?.source?.kind)}
        modelScope={usageModelSource?.kind === ModelSourceKind.LOCAL && usageModelSource.nativeAdapterKind === "claude-agent-sdk-stdio" ? "claude-family" : undefined}
        modelId={usageModelId} providerName={usageProvider.displayName} loading={taskAccountUsage.loading}
        failed={taskAccountUsage.failed} now={taskAccountUsage.now} colors={colors} locale={locale} />}
      actions={([
        ...taskShortcuts.actions,
        ...taskLiveScreens.map((screen): MobileTaskHeaderAction => {
          const key = "screen:" + mobileLiveScreenKey(screen);
          return { id: `shortcut:${key}`, label: screen.name, shortcut: { icon: "screen", key }, disabled: !liveScreenSource,
            onPress: () => { if (liveScreenSource && liveScreenSource.ownerKey === client.taskHeaderSourceKey()) {
              setSelectedLiveScreen({ source: liveScreenSource, screen, presenting: false });
            } } };
        }),
        ...(partnerIdentity.partner && partnerCall ? [{ id: "partner-voice" as const, label: mobilePartnerVoiceCopy(locale).title,
          onPress: () => partnerCall.open(partnerIdentity.partner!.partnerId),
          disabled: state.status !== "connected" || state.busy || attachmentBusy || voice.busy }] : []),
        ...(partnerIdentity.partner && partnerGlanceApi ? [{ id: 'partner-glance' as const, label: locale === 'zh-CN' ? '近况' : 'At a glance',
          onPress: () => setPartnerGlanceOwner(partnerConversationTransport?.ownerKey), disabled: state.status !== 'connected' || state.busy || voice.busy }] : []),
        ...(partnerIdentity.partner ? [{ id: 'reply-quotes' as const, label: locale === 'zh-CN' ? `${quoteDisplay.visible ? '隐藏' : '显示'}引用` : `${quoteDisplay.visible ? 'Hide' : 'Show'} reply quotes`,
          onPress: () => { void mobileReplyQuotePreferences.save(!quoteDisplay.visible).catch(failure => setLocalError(errorText(failure))); }, disabled: !quoteDisplay.ready || quoteDisplay.saving }] : []),
        ...(sideChatControls?.canOpen ? [{ id: "side-chat" as const, label: mobileSideChatCopy(locale).create,
          onPress: () => askInSideChat(), disabled: state.busy || voice.busy || attachmentBusy }] : []),
        ...(sideChatControls && sideChatControls.children.length > 0 ? [{ id: "side-chats" as const, label: mobileSideChatCopy(locale).list,
          onPress: () => { sideChatsOwner.current = sideChatControls.surfaceOwnerKey; setSideChatsVisible(true); },
          disabled: state.busy || voice.busy || attachmentBusy }] : []),
        ...(session?.derivationOrigin?.sideChat && session.derivationOrigin.sourceSessionAvailable ? [{ id: "side-chat-parent" as const,
          label: mobileSideChatCopy(locale).back, onPress: () => { void client.select(session.derivationOrigin!.sourceSessionId)
            .catch((failure) => setLocalError(errorText(failure))); }, disabled: state.busy || voice.busy || attachmentBusy }] : []),
        ...(!partnerIdentity.partner && state.taskSource?.kind !== "joined" && headerRole.role !== "worker" ? [
          { id: "rename" as const, label: mobileMessage(locale, "common.rename"),
            onPress: () => {
              if (!headerSourceKey || !session || !taskMetadataCurrent(headerSourceKey)) return;
              taskMetadataOccurrence.current++; setRenameTask({ ownerKey: headerSourceKey, name: session.displayName });
            },
            disabled: !headerSourceKey || headerRole.role === undefined || state.status !== "connected" || state.busy || attachmentBusy || voice.busy },
          { id: "pin" as const, label: mobileMessage(locale, session?.pinned ? "common.unpin" : "common.pin"),
            onPress: () => { if (headerSourceKey && session) mutateTaskMetadata(headerSourceKey, () => client.setSessionPinned(session.sessionId, !session.pinned)); },
            disabled: !headerSourceKey || headerRole.role === undefined || state.status !== "connected" || state.busy || attachmentBusy || voice.busy },
          { id: "archive" as const, label: mobileMessage(locale, session?.archived ? "common.restore" : "common.archive"),
            onPress: () => {
              if (!headerSourceKey || !session) return;
              mutateTaskMetadata(headerSourceKey, () => {
                if (session.archived) return client.setSessionArchived(session.sessionId, false);
                const occurrence = taskMetadataOccurrence.current;
                const current = () => taskMetadataOccurrence.current === occurrence && taskMetadataCurrent(headerSourceKey);
                return archiveMobileSession(client, session.sessionId, locale, current, () => { if (current()) onBack(); });
              });
            },
            disabled: !headerSourceKey || headerRole.role === undefined || state.status !== "connected" || state.busy || attachmentBusy || voice.busy || (session?.archived === true && session.collaborationWorker === true) },
          { id: "delete" as const, label: mobileMessage(locale, "common.deleteTask"), destructive: true,
            onPress: deleteCurrentTask,
            disabled: !headerSourceKey || headerRole.role === undefined || state.status !== "connected" || state.busy || attachmentBusy || voice.busy }
        ] : []),
        ...(onTaskSharing ? [{ id: "task-sharing" as const, label: state.taskSource?.kind === "joined" ? mobileTaskSharingCopy(locale).leave : mobileTaskSharingCopy(locale).title,
          disabled: state.busy || attachmentBusy || voice.busy, onPress: onTaskSharing }] : []),
        { id: "search" as const, label: mobileMessage(locale, "conversationSearch.title"), onPress: openConversationSearch,
          disabled: !partnerIdentity.ready || state.detail === undefined || state.busy || attachmentBusy || voice.busy },
        ...(state.owner?.taskTagCatalog?.taskTags ?? []).slice(0, 7).map((tag) => ({
          id: `tag:${tag.taskTagId}` as const,
          label: mobileTaskTagName(tag, locale),
          swatch: { color: mobileTaskTagColor(tag.color, colors.dark), selected: session?.taskTags.some(candidate => candidate.taskTagId === tag.taskTagId) === true },
          onPress: () => {
            if (!session) return;
            const attached = session.taskTags.some((candidate) => candidate.taskTagId === tag.taskTagId);
            void client.setSessionTaskTag(session.sessionId, tag.taskTagId, !attached).catch((error) => setLocalError(errorText(error)));
          },
          disabled: state.status !== "connected" || state.busy || attachmentBusy || voice.busy
        })),
        { id: "tags" as const, label: mobileMessage(locale, "taskTags.manage"),
          onPress: () => setTaskTagsVisible(true),
          disabled: state.status !== "connected" || session === undefined || state.busy || attachmentBusy || voice.busy },
        { id: "clone" as const, label: mobileMessage(locale, "clone.title"),
          onPress: () => { setSessionMentionsVisible(false); setWorkspaceMentionsVisible(false); setCatalogMentionsVisible(false); setContextVisible(false); setRuntimeControlsVisible(false); setNativeTreeVisible(false); setForkEventId(undefined); setRewindEventId(undefined); setCloneVisible(true); },
          disabled: !cloneControls?.canClone || state.busy || attachmentBusy || voice.busy },
        { id: "branches" as const, label: mobileMessage(locale, "task.branches"),
          onPress: () => { setSessionMentionsVisible(false); setWorkspaceMentionsVisible(false); setCatalogMentionsVisible(false); setContextVisible(false); setRuntimeControlsVisible(false); setNativeTreeVisible(true); },
          disabled: state.status !== "connected" || nativeTreeControls === undefined || state.busy || attachmentBusy || voice.busy || interactions.length > 0 },
        { id: "context" as const, label: contextControls?.usage ? mobileMessage(locale, "task.contextPercent", { percent: contextControls.usage.percent }) : mobileMessage(locale, "task.context"),
          onPress: () => { setSessionMentionsVisible(false); setWorkspaceMentionsVisible(false); setCatalogMentionsVisible(false); setNativeTreeVisible(false); setRuntimeControlsVisible(false); setContextVisible(true); },
          disabled: state.status !== "connected" || contextControls === undefined && objectiveApi === undefined && collaborationApi === undefined || state.busy || attachmentBusy || voice.busy || interactions.length > 0 },
        ...(collaborationApi ? [{ id: "collaboration" as const, label: mobileCollaborationCopy(locale).title,
          onPress: () => { setContextVisible(false); setRuntimeControlsVisible(false); setCollaborationVisible(true); },
          disabled: state.busy || attachmentBusy || voice.busy }] : []),
        { id: "controls" as const, label: mobileMessage(locale, partnerRead.partner ? "partnerProfile.title" : "task.controls"),
          onPress: () => { setSessionMentionsVisible(false); setWorkspaceMentionsVisible(false); setCatalogMentionsVisible(false); setNativeTreeVisible(false); setContextVisible(false); openRuntimeControls(); },
          disabled: state.status !== "connected" || !partnerRead.ready || (partnerRead.partner ? !partnerProfileTransport : !runtimeControlsAvailable)
            || state.busy || attachmentBusy || voice.busy || interactions.length > 0 },
        ...(remoteDesktopDeviceId ? [{ id: "remote-desktop" as const, label: mobileRemoteDesktopCopy(locale).title,
          onPress: () => onRemoteDesktop(remoteDesktopDeviceId),
          disabled: state.status !== "connected" || state.busy || attachmentBusy || voice.busy }] : []),
        { id: "copy-link" as const, label: mobileMessage(locale, copyBusy ? "actions.copyingLink" : "actions.copyTaskLink"),
          onPress: () => void copyPublicTaskLink(),
          disabled: copyBusy || session === undefined || (state.status !== "connected" && state.status !== "offline") },
        ...(client.canOpenFiles() ? [{ id: "files" as const, label: mobileMessage(locale, "task.files"),
          onPress: () => onFiles(), disabled: state.status !== "connected" || attachmentBusy }] : []),
        { id: "refresh" as const, label: mobileMessage(locale, "common.refresh"), onPress: () => { headerRole.retry(); void client.refresh(); }, disabled: attachmentBusy }
      ] satisfies readonly MobileTaskHeaderAction[]).filter(action => state.taskSource?.kind !== "joined"
        || ["task-sharing", "search", "context", "controls", "refresh"].includes(action.id))} />
    {state.taskSource?.kind === "joined" && <View style={[styles.queue, readingSurface, { gap: 8 }]}>
      <View style={styles.actionRow}>
        <Action colors={colors} compact label={mobileTaskSharingCopy(locale).stop} disabled={state.busy || state.status !== "connected"}
          onPress={() => void client.controlSharedTask("stop").catch(failure => setLocalError(errorText(failure)))} />
        <Action colors={colors} compact label={mobileTaskSharingCopy(locale).resume} disabled={state.busy || state.status !== "connected"}
          onPress={() => void client.controlSharedTask("resume").catch(failure => setLocalError(errorText(failure)))} />
        <Action colors={colors} compact label={`${mobileTaskSharingCopy(locale).backend}: ${state.detail?.backends.find(item => item.backendId === session?.backendId)?.displayName ?? ""}`}
          disabled={state.busy || state.status !== "connected"} onPress={() => setSharedBackendChoices(value => !value)} />
        {runtimeControls?.canSetEffort && <Action colors={colors} compact
          label={`${mobileTaskSharingCopy(locale).thinking}: ${session?.model?.effortId && session.model.effortId !== "off" ? mobileTaskSharingCopy(locale).enabled : mobileTaskSharingCopy(locale).disabled}`}
          disabled={state.busy || state.status !== "connected"} onPress={() => void client.setSharedTaskRuntime({ effort: session?.model?.effortId && session.model.effortId !== "off" ? "off" : "xhigh" }).catch(failure => setLocalError(errorText(failure)))} />}
      </View>
      {sharedBackendChoices && <ScrollView style={{ maxHeight: 180 }}>
        {(state.detail?.backends ?? []).map(backend => <Action key={backend.backendId} colors={colors} label={backend.displayName || backend.backendId}
          disabled={state.busy || state.status !== "connected"} onPress={() => {
            setSharedBackendChoices(false); void client.setSharedTaskRuntime({ backendId: backend.backendId }).catch(failure => setLocalError(errorText(failure)));
          }} />)}
      </ScrollView>}
    </View>}
    <Text accessibilityLiveRegion="polite" style={[styles.caption, styles.queue, readingSurface, { color: colors.muted }]}>
      {codexReconnect ? mobileMessage(locale, codexReconnect.backoff === "capacity" ? "task.codexCapacityBackoff"
        : codexReconnect.backoff === "rate-limit" ? "task.codexRateLimitBackoff" : "task.codexReconnecting", codexReconnect)
        : mobileMessage(locale, state.liveStatus === "streaming" ? "task.live"
          : state.liveStatus === "verifying" ? "task.checkingLive"
            : state.liveStatus === "polling" ? "task.polling" : "task.updatesPaused")}
    </Text>
    {state.status === "offline" && state.offlineSnapshotAt !== undefined
      && <MobileOfflineNotice cachedAt={state.offlineSnapshotAt} locale={locale} colors={colors} />}
    {state.error && <Banner text={localizeWorktreeRestoreMessage(state.error, locale)} colors={colors} />}
    {headerRole.failed && <View accessibilityLiveRegion="polite" style={[styles.connectionNotice, readingSurface]}>
      <Text style={[styles.caption, styles.fill, { color: colors.muted }]}>{mobileMessage(locale, "task.headerRoleUnavailable")}</Text>
      <Action label={mobileMessage(locale, "common.retry")} colors={colors} onPress={headerRole.retry} testID="task.header-role.retry" />
    </View>}
    {partnerRead.failed && <View accessibilityLiveRegion="polite" style={[styles.connectionNotice, readingSurface]}>
      <Text style={[styles.caption, styles.fill, { color: colors.muted }]}>{mobileMessage(locale, "partnerDirectory.readFailed")}</Text>
      <Action label={mobileMessage(locale, "common.retry")} colors={colors} onPress={partnerRead.retry} testID="task.partner-read.retry" />
    </View>}
    {fileShareBusy && <View accessibilityLiveRegion="polite" style={[styles.connectionNotice, { backgroundColor: colors.surface, borderColor: colors.border }]}>
      <ActivityIndicator color={colors.accent} />
      <Text style={[styles.caption, styles.fill, { color: colors.muted }]}>{formatMobileFileShareProgress(fileShareProgress, locale)}</Text>
    </View>}
    {conversationShare.notice && <Banner text={conversationShare.notice} colors={colors} />}
    <View ref={timelineViewportRef} collapsable={false} style={styles.fill} onLayout={(event) => {
      focusLayout.resize(event.nativeEvent.layout.height);
      const follow = currentTimelineFollow();
      if (follow) {
        follow.viewportHeight = event.nativeEvent.layout.height;
        confirmShortTimelineTail(follow);
      }
      setImageViewportPulse((value) => value + 1);
    }}>
    <FlatList key={timelineListKey} CellRendererComponent={FocusCell} ref={timelineListRef} data={displayRows} testID="task.timeline"
      extraData={{ selection: conversationShare.selectedIds, visibleTimelineRows, imageViewportPulse, searchFocus }} keyExtractor={(row) => !isWorkGroup(row) && row.kind === "user" && row.operationId ? `local-send:${row.operationId}` : row.id} style={styles.fill} contentContainerStyle={styles.list}
      maintainVisibleContentPosition={earlierPagingAvailable || historyView.anchored ? { minIndexForVisible: 1 } : undefined}
      viewabilityConfig={timelineViewability} onViewableItemsChanged={onTimelineRowsVisible}
      scrollEventThrottle={100} onScroll={(event) => {
        historyView.motion.sample(event.nativeEvent.contentOffset.y, focusLayout.positioning);
        observeReadingScroll(event.nativeEvent);
        focusLayout.scroll(event.nativeEvent.contentOffset.y, event.nativeEvent.layoutMeasurement.height, event.nativeEvent.contentSize.height);
        if (initialTimelineTail.requested && !initialTimelineTail.finished) {
          const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
          if (layoutMeasurement.height > 0 && contentSize.height - contentOffset.y - layoutMeasurement.height <= 1) initialTimelineTail.finished = true;
        }
        observeTimelineScroll(event.nativeEvent);
        setImageViewportPulse((value) => value + 1);
      }}
      onScrollBeginDrag={(event) => {
        historyView.motion.begin();
        initialTimelineTail.finished = true;
        interruptFocus();
        if (useReadingPosition && requestedReadingPosition) onReadingPositionHandled?.(requestedReadingPosition);
        retireSendFollowForTimeline();
        const follow = currentTimelineFollow();
        if (follow) {
          if (follow.reply?.mode === "holding") {
            follow.position = "earlier";
            follow.reply.mode = undefined;
          }
          follow.motion = "dragging";
          follow.dragStart = event?.nativeEvent.contentOffset.y ?? follow.offset;
          follow.earlierRequested = undefined;
          if (event && follow.dragStart !== undefined && follow.dragStart <= 1) observeTimelineScroll(event.nativeEvent);
        }
      }}
      onScrollEndDrag={(event) => {
        historyView.motion.release();
        observeReadingScroll(event.nativeEvent);
        recordReadingPosition.current?.();
        const follow = currentTimelineFollow();
        if (follow?.motion !== "dragging") return;
        observeTimelineScroll(event.nativeEvent);
        follow.motion = "released";
      }}
      onMomentumScrollBegin={() => {
        if (!focusLayout.positioning) historyView.motion.coast(true);
        const follow = currentTimelineFollow();
        if (follow?.motion === "released") follow.motion = "momentum";
      }}
      onMomentumScrollEnd={(event) => {
        historyView.motion.coast(false);
        focusLayout.scroll(event.nativeEvent.contentOffset.y, event.nativeEvent.layoutMeasurement.height, event.nativeEvent.contentSize.height);
        focusLayout.settled();
        observeReadingScroll(event.nativeEvent);
        recordReadingPosition.current?.();
        const follow = currentTimelineFollow();
        if (follow?.motion !== "momentum") return;
        observeTimelineScroll(event.nativeEvent);
        follow.motion = "idle";
      }}
      onContentSizeChange={(width, height) => {
        focusLayout.content(height);
        const follow = currentTimelineFollow(), previous = follow?.measurement;
        if (follow) {
          follow.measurement = { width, height, older: state.older };
          if (follow.reply && (!previous || previous.width !== width || previous.older !== state.older)) follow.reply.grew = false;
          if (previous && previous.older !== state.older && follow.position === "latest") {
            follow.position = "unmeasured";
            follow.initialRequested = false;
          }
        }
        const initialScroll = scrollInitialTimelineTail(true);
        if (follow) confirmShortTimelineTail(follow);
        if (acceptedFollow?.seek?.waitingForMeasurement && sendFollowTarget && !sendFollowVisible && currentSendFollow(acceptedFollow)) {
          latestSendFollowRef.current = undefined;
          acceptedFollow.list.scrollToIndex({ index: sendFollowIndex, animated: false, viewPosition: 0.2 });
          return;
        }
        if (initialScroll || hasAcceptedFollow || latestSendFollowRef.current !== undefined || state.historyBusy || client.state.historyBusy
          || follow?.position !== "latest" || follow.motion === "dragging" || follow.motion === "momentum"
          || !previous || previous.older !== state.older || client.state.older !== state.older || previous.width !== width || previous.height >= height) return;
        if (follow.reply?.turn !== tailReply) return;
        if (follow.reply) follow.reply.grew = true;
        if (holdLongReply(follow)) return;
        timelineListRef.current?.scrollToEnd({ animated: false });
      }}
      onScrollToIndexFailed={({ averageItemLength, index }) => {
        if (acceptedFollow?.seek?.index === index && sendFollowTarget && currentSendFollow(acceptedFollow)) {
          // Seek into the native measurement window once. A content layout
          // can then retry the same user row at its current index.
          acceptedFollow.seek.waitingForMeasurement = true;
          acceptedFollow.list.scrollToOffset({ offset: Math.max(0, averageItemLength * index), animated: false });
          return;
        }
        const follow = currentTimelineFollow();
        if (follow?.reply?.mode === "holding" && follow.reply.turn === tailReply && follow.reply.turn.index === index) {
          // Don't lock an unmeasured list at the old offset. Retry only on later growth.
          follow.reply.mode = undefined;
          follow.reply.grew = false;
          setNewTimelineMessages(undefined);
          timelineListRef.current?.scrollToEnd({ animated: false });
          return;
        }
        const search = searchScrollRef.current;
        if (search && searchOwnerRef.current.open && searchOwnerRef.current.scope === search.scope && search.index === index) {
          if (search.retried) return;
          search.retried = true;
          timelineListRef.current?.scrollToOffset({ offset: Math.max(0, averageItemLength * index), animated: false });
          search.timer = setTimeout(() => {
            if (taskMountedRef.current && searchScrollRef.current === search && searchOwnerRef.current.open && searchOwnerRef.current.scope === search.scope)
              timelineListRef.current?.scrollToIndex({ index, animated: false, viewPosition: 0.2 });
          }, 80);
          return;
        }
        if (messageFocusKey === undefined || index !== messageFocusIndex
          || readingFocus === undefined && messageFocusKey !== messageFocusHighlight) return;
        if (focusLayout.interrupted(messageFocusKey) || messageFocusRetryKeyRef.current === messageFocusKey) return;
        messageFocusRetryKeyRef.current = messageFocusKey;
        timelineListRef.current?.scrollToOffset({ offset: Math.max(0, averageItemLength * index), animated: false });
        if (messageFocusRetryRef.current !== undefined) clearTimeout(messageFocusRetryRef.current);
        messageFocusRetryRef.current = setTimeout(() => {
          const current = readingFocus ? client.taskHeaderSourceKey() === readingFocusOwner : messageFocusKey === messageFocusHighlight;
          if (taskMountedRef.current && current && !focusLayout.interrupted(messageFocusKey) && AppState.currentState === "active"
            && client.taskHeaderSourceKey() === headerSourceKey) {
            timelineListRef.current?.scrollToIndex({ index, animated: false, viewPosition: 0,
              viewOffset: readingFocus?.viewOffset ?? focusLayout.lead });
            if (readingFocus) onReadingPositionHandled?.(readingFocus);
          }
          messageFocusRetryRef.current = undefined;
        }, 80);
      }}
      ListHeaderComponent={<View>
        <MobileSessionDerivationMarker controls={client.taskDerivationOriginControls()} colors={colors} locale={locale}
          busy={state.busy || attachmentBusy || voice.busy} onOpen={onOpenDerivationOrigin} />
        <View style={styles.historyActions}>
        {state.window && <Action label={mobileMessage(locale, "task.returnLatest")} colors={colors} onPress={() => {
          const request = newerHistoryRef.current;
          if (headerSourceKey && ordinaryReadingTask) {
            readingMeasurement.current?.abort();
            client.rememberTaskReadingPosition(headerSourceKey);
          }
          client.latest();
          newerHistoryRef.current = undefined;
          request?.abort();
        }} />}
        {!historyView.historyEnd && <Action label={mobileMessage(locale, state.historyBusy ? "task.loadingHistory" : "task.loadEarlier")} colors={colors}
          disabled={historyView.held || state.historyBusy || state.status !== "connected"}
          onPress={loadTimelineEarlier} />}
        </View>
      </View>}
      ListEmptyComponent={<Centered label={mobileMessage(locale, !partnerIdentity.ready ? "task.loading" : chasingHiddenHistory
        ? "task.loadingHistory" : state.status === "offline" ? state.detail ? "task.offlineEmpty" : "task.offlineMissing" : "task.empty")} colors={colors} />}
      ListFooterComponent={canLoadNewerHistory || delegatedControls ? <View style={styles.list} pointerEvents={conversationShare.active ? "none" : "auto"}
        onLayout={(event) => { if (searchOwnerRef.current.scope === searchScope) { searchFooterRef.current.y = event.nativeEvent.layout.y; scrollSearchFooter(); } }}>
        {delegatedAffinity.orphanEntries.map((entry) => <View key={entry.key}
          style={searchVisible && searchFocus?.scope === searchScope && searchFocus.sourceKey === entry.key ? { outlineWidth: 1, outlineOffset: 1, outlineColor: colors.accent } : undefined}
          onLayout={(event) => { if (searchOwnerRef.current.scope === searchScope) { searchFooterRef.current.items.set(`delegated/${entry.key}`, event.nativeEvent.layout.y); scrollSearchFooter(); } }}>{renderDelegatedCard(entry)}</View>)}
        {delegated.phase === "loading" && <View accessibilityLiveRegion="polite" style={[styles.connectionNotice, readingSurface]}>
          <ActivityIndicator color={colors.muted} />
          <Text style={[styles.caption, styles.fill, { color: colors.muted }]}>{mobileDelegatedTaskMessage(locale, "loading")}</Text>
          <Action label={mobileDelegatedTaskMessage(locale, "cancel")} colors={colors} compact onPress={delegated.cancel} />
        </View>}
        {(delegated.phase === "error" || delegated.phase === "cancelled") && <View accessibilityLiveRegion="polite" style={[styles.connectionNotice, readingSurface]}>
          <Text style={[styles.caption, styles.fill, { color: colors.muted }]}>{mobileDelegatedTaskMessage(locale,
            delegated.phase === "cancelled" ? "cancelled" : delegated.error ?? "readFailed")}</Text>
          <Action label={mobileDelegatedTaskMessage(locale, "retry")} colors={colors} compact onPress={delegated.retry} />
        </View>}
        {canLoadNewerHistory && <Action label={mobileMessage(locale, state.historyBusy ? "task.loadingHistory" : "task.loadNewer")} colors={colors}
          disabled={historyView.held || state.historyBusy || state.status !== "connected"} onPress={loadTimelineNewer} />}
      </View> : undefined}
      renderItem={({ item }) => {
        const focused = searchVisible && searchFocus?.scope === searchScope && searchFocus.itemKey === item.id;
        const content = renderTimelineItem(item, focused);
        return <View onLayout={tailReply?.ids.has(item.id) ? event => {
          const follow = currentTimelineFollow();
          const height = event.nativeEvent.layout.height;
          if (!follow?.reply || follow.reply.turn !== tailReply || !Number.isFinite(height) || height <= 0) return;
          follow.reply.heights.set(item.id, height);
          holdLongReply(follow);
        } : undefined} style={focused ? { outlineWidth: 1, outlineOffset: 1, outlineColor: colors.accent } : undefined}>{partnerIdentity.partner && !isWorkGroup(item) ? <MobilePartnerConversationRow row={item}
          ownerKey={partnerConversationTransport!.ownerKey} preset={partnerIdentity.partner.avatar} partner={partnerIdentity.partner} timestamp={partnerTimeGroups.get(item.id)}
          colors={colors} locale={locale} animate={state.status === "connected" && state.window === undefined && !state.historyBusy}>
          {content}
        </MobilePartnerConversationRow> : content}</View>;
      }} />
    {newTimelineMessages !== undefined && newTimelineMessages === timelineFollow && !state.historyBusy
      && <View style={styles.timelineLatestAction} accessibilityLiveRegion="polite">
      <Action label={mobileMessage(locale, "task.returnLatest")} colors={colors} compact onPress={jumpToLatestTimeline} />
    </View>}
    </View>
    {voiceSurfaceActive && !drawerMounted && !conversationShare.active && <MobilePhoneDiagnosticsCard
      transport={client.phoneDiagnosticsTransport?.()} diagnostics={mobileDiagnostics} colors={colors} locale={locale}
      metadata={{ appVersion: Constants.expoConfig?.version || "unknown",
        platform: Platform.OS === "android" || Platform.OS === "ios" ? Platform.OS : "unknown" }} />}
    <View testID="task.controls-viewport" pointerEvents="box-none" style={controlsRegion}>
    {(state.window !== undefined || !outboxOwnerCurrent) && unsentOutbox.length > 0 && <View style={styles.queueRegion} testID="task.local-outbox">
      <Text style={[styles.section, readingSurface, { color: colors.muted }]}>{mobileMessage(locale, "task.outbox")}</Text>
      <ScrollView nestedScrollEnabled style={styles.queueScroll} contentContainerStyle={styles.queueList} keyboardShouldPersistTaps="handled">
        {unsentOutbox.map((item, index) => <View key={item.id}
          style={[styles.queueCard, { backgroundColor: colors.surface, borderColor: colors.border }]}>
          <Text style={[styles.caption, { color: item.state === "failed" ? colors.negative : colors.muted }]}>
            {index + 1} · {mobileMessage(locale, item.state === "failed" ? "task.outboxFailed"
              : item.state === "confirming" ? "task.operationUnknown" : item.state === "restoring"
                ? "task.outboxRestoring" : item.state === "staging" ? "common.saving" : "task.outboxQueued")}
          </Text>
          {outboxOwnerCurrent && <Text selectable style={[styles.body, { color: colors.ink }]}>{item.input.text}</Text>}
          {outboxOwnerCurrent && item.input.attachments.map((attachment) => <Text key={attachment.attachmentId} style={[styles.caption, { color: colors.muted }]}>{attachment.fileName}</Text>)}
          <Text style={[styles.caption, { color: colors.muted }]}>{!outboxOwnerCurrent ? mobileMessage(locale, "task.outboxOwnerUnverified") : item.error || mobileMessage(locale,
            item.state === "confirming" ? "task.outboxUnknownHint" : "task.outboxHint")}</Text>
          <View style={styles.queueActions}>
            {item.state === "confirming" ? <Action label={mobileMessage(locale, "receipt.check")} colors={colors} compact
              disabled={state.status !== "connected" || state.busy} onPress={() => void client.reconcile()} /> : <>
              {outboxOwnerCurrent && item.state === "failed" && <Action label={mobileMessage(locale, "common.retry")} colors={colors} compact
                disabled={state.busy || voice.busy || attachmentBusy || queueEdit !== undefined}
                onPress={() => void client.retryTaskOutbox(item.id).catch((error) => setLocalError(errorText(error)))} />}
              {item.attempted && item.failureKind !== "rejected" && <Action label={mobileMessage(locale, "receipt.check")} colors={colors} compact
                disabled={state.status !== "connected" || state.busy} onPress={() => void client.checkTaskOutbox(item.id).catch((error) => setLocalError(errorText(error)))} />}
              {outboxOwnerCurrent && (item.state === "queued" || item.state === "failed") && (!item.attempted || item.failureKind === "rejected") && <Action label={mobileMessage(locale, "common.edit")} colors={colors} compact
                disabled={state.busy || voice.busy || attachmentBusy || queueEdit !== undefined}
                onPress={() => void client.editTaskOutbox(item.id).catch((error) => setLocalError(errorText(error)))} />}
              {item.state !== "restoring" && (!item.attempted || item.failureKind === "rejected") && <Action label={mobileMessage(locale, "common.remove")} colors={colors} compact
                disabled={state.busy || voice.busy || attachmentBusy}
                onPress={() => confirmCancelTaskOutbox(item)} />}
            </>}
          </View>
        </View>)}
      </ScrollView>
    </View>}
    {voiceSurfaceActive && !drawerMounted && !workerReadOnly && session && !session.archived && composerOwnerReady
      && !partnerCall?.active && queueEdit === undefined && !interactions.length && !conversationShare.active
      && <MobilePluginUiNotice scope={headerSourceKey ?? session.sessionId} state={state} colors={colors} locale={locale}
        getTransport={() => client.extensionCatalogTransport()} disabled={state.busy || voice.busy || attachmentBusy || queueMutationPending} />}
    {pluginContinuation && <MobilePluginGroupContinuation key={pluginContinuation.ownerKey} transport={pluginContinuation}
      disabled={state.busy || voice.busy || queueMutationPending || interactions.length > 0 || queueEdit !== undefined}
      colors={colors} locale={locale} />}
    {(queueItems.length > 0 || retryableQueueItems.length > 0 || sharedQueueResume !== undefined) && <View ref={queueViewportRef} collapsable={false} style={styles.queueRegion}
      onLayout={() => setImageViewportPulse(value => value + 1)}>
      <View style={sharedQueueResume === undefined ? undefined : styles.actionRow}>
        <Text style={[styles.section, readingSurface, { color: colors.muted }]}>{mobileMessage(locale, "task.queue")}</Text>
        {sharedQueueResume && <Action label={mobileMessage(locale, sharedQueueResume.pending
          ? "receipt.check" : "task.resumeQueue")} colors={colors} compact disabled={state.busy || queueMutationPending}
          onPress={() => mutateQueue(() => {
            if (!sharedQueueResume.pending) return client.resumeSharedTaskQueue(sharedQueueResume.authorityKey);
            if (client.taskSharedQueueResumeControl()?.authorityKey === sharedQueueResume.authorityKey) return client.reconcile();
            return Promise.resolve();
          })} />}
      </View>
      <ScrollView nestedScrollEnabled style={styles.queueScroll} contentContainerStyle={styles.queueList}
        keyboardShouldPersistTaps="handled" onScroll={() => setImageViewportPulse(value => value + 1)} scrollEventThrottle={100}>
      {queueItems.map((item, index) => {
        const editing = queueEdit?.lease.queueItemId === item.queueItemId;
        const disabled = state.busy || voice.busy || state.status !== "connected" || queueMutationPending || interactions.length > 0 || (!!queueEdit && !editing);
        const editableText = queueItemText(item.input);
        const quotaRetryAt = queueQuotaRetryAt(item);
        const sender = state.taskSource?.kind !== "joined" && item.sourceKind === QueueSourceKind.BACKEND && !item.sharedTaskAuthor
          ? readTaskMessageSource(item.taskMessageOrigin) : undefined;
        const senderLabel = sender && taskMessageSourceLabel(sender, locale === "zh-CN");
        const letterOwner = partnerIdentity.partner && !editing && !sender?.groupReplyUnavailable && !sender?.groupReply ? partnerConversationTransport?.ownerKey : undefined;
        return <View key={item.queueItemId} style={[styles.queueCard, { backgroundColor: colors.surface, borderColor: editing ? colors.accent : colors.border }]}>
          <Text style={[styles.caption, { color: colors.muted }]}>{mobileMessage(locale, "task.queued")} {index + 1} · {item.held
            ? locale === "zh-CN" ? "已暂挂" : "Held" : queueState(item.state, locale)}{item.editLocked && !editing ? mobileMessage(locale, "task.editingElsewhere") : ""}</Text>
          {quotaRetryAt !== undefined && <Text style={[styles.caption, { color: colors.muted }]}>{mobileMessage(locale, "task.queueQuotaWait", {
            time: new Date(quotaRetryAt).toLocaleString(locale)
          })}</Text>}
          {item.sharedTaskAuthor && <Text style={[styles.caption, { color: colors.muted }]}>
            {taskParticipantDisplayName(item.sharedTaskAuthor, item.sessionId) ?? sharedParticipantLabel}
          </Text>}
          {letterOwner && senderLabel ? <MobileTaskLetter
            key={JSON.stringify([letterOwner, item.sessionId, item.version?.generation.toString(), item.version?.revision?.value.toString()])}
            label={senderLabel} body={queueItemSummary(item, locale)} colors={colors} /> : <>
            {senderLabel && <Text style={[styles.caption, { color: colors.muted }]}>{senderLabel}</Text>}
            <Text selectable style={[styles.body, { color: colors.ink }]}>{queueItemSummary(item, locale)}</Text>
          </>}
          <View style={styles.actionRow}>{client.taskQueueImagePages(item.queueItemId).map((image, imageIndex, images) =>
            <MobileTimelineImage key={image.pageId} client={client} page={image} eventId="" queueItemId={item.queueItemId}
              ownerKey={client.timelineImagePreviewOwnerKey()} eligible={client.timelineImagePreviewOwnerKey() !== undefined} viewportPulse={imageViewportPulse}
              viewportRef={queueViewportRef} maximumWidth={180} colors={colors} locale={locale}
              openLabel={mobileMessage(locale, "task.openImage", { index: imageIndex + 1, count: images.length, name: image.title })}
              disabled={!client.timelineImagePreviewOwnerKey()} onOpen={() => {
                void imageGallery.open(signal => client.openQueueImageGallery(item.queueItemId, image.pageId, signal))
                  .catch(failure => setLocalError(errorText(failure)));
              }} />)}</View>
          <View style={styles.queueActions}>
            {!workerReadOnly && state.taskSource?.kind !== "joined" && [QueueDeliveryMode.PROMPT, QueueDeliveryMode.FOLLOW_UP].includes(item.deliveryMode)
              && <Action label={item.held ? (locale === "zh-CN" ? "恢复此消息" : "Release message") : (locale === "zh-CN" ? "暂挂此消息" : "Hold message")}
                colors={colors} compact disabled={disabled || editing || item.editLocked}
                onPress={() => mutateQueue(() => client.setQueueItemHold(item, !item.held))} />}
            {queueCapabilities.edit && !item.held && queueSteerRunId !== undefined && item.sourceKind === QueueSourceKind.UI && item.sharedTaskAuthor === undefined
              && <Action label={mobileMessage(locale, "task.steerQueuedInput")} colors={colors} compact
                disabled={disabled || editing || item.editLocked}
                onPress={() => mutateQueue(() => client.steerQueueItemNow(item.queueItemId, queueSteerRunId))} />}
            {queueCapabilities.edit && client.taskQueueItemOwned(item) && <Action label={editing ? mobileMessage(locale, "composer.editing") : mobileMessage(locale, "common.edit")} colors={colors} compact
              disabled={disabled || editing || item.editLocked || editableText === undefined}
              onPress={() => void beginQueueEdit(item)} />}
            {queueCapabilities.cancel && client.taskQueueItemOwned(item) && <Action label={mobileMessage(locale, "common.remove")} colors={colors} compact
              disabled={disabled || editing}
              onPress={() => mutateQueue(() => client.cancelQueueItem(item.queueItemId))} />}
            {queueCapabilities.reorder && <Action label={mobileMessage(locale, "task.moveUp")} colors={colors} compact
              disabled={disabled || editing || index === 0}
              onPress={() => mutateQueue(() => client.moveQueueItem(item.queueItemId, "up"))} />}
            {queueCapabilities.reorder && <Action label={mobileMessage(locale, "task.moveDown")} colors={colors} compact
              disabled={disabled || editing || index === queueItems.length - 1}
              onPress={() => mutateQueue(() => client.moveQueueItem(item.queueItemId, "down"))} />}
          </View>
        </View>;
      })}
      {retryableQueueItems.map(item => <View key={item.queueItemId} style={[styles.queueCard, { backgroundColor: colors.surface, borderColor: colors.border }]}>
        <Text style={[styles.caption, { color: colors.negative }]}>{queueWorkdirMissing(item)
          ? (locale === "zh-CN" ? "找不到工作目录，恢复后重试" : "Working directory missing. Restore it and retry.")
          : queueState(item.state, locale)}</Text>
        {item.sharedTaskAuthor && <Text style={[styles.caption, { color: colors.muted }]}>
          {taskParticipantDisplayName(item.sharedTaskAuthor, item.sessionId) ?? sharedParticipantLabel}
        </Text>}
        <Text selectable style={[styles.body, { color: colors.ink }]}>{queueItemSummary(item, locale)}</Text>
        <View style={styles.queueActions}><Action label={mobileMessage(locale, "common.retry")} colors={colors} compact
          disabled={state.busy || voice.busy || queueMutationPending || interactions.length > 0 || queueEdit !== undefined}
          onPress={() => mutateQueue(() => client.retryQueueItem(item))} /></View>
      </View>)}
      </ScrollView>
    </View>}
    {state.pending.filter((item) => item.sessionId === state.selectedId).map((item) => <View key={item.operationId} style={styles.pending}>
      <Text style={[styles.warning, { color: colors.negative }]}>{mobileMessage(locale,
        item.state === "unknown" ? "task.operationUnknown" : "task.awaitingResult")} · {item.operationId}</Text>
      <Action label={mobileMessage(locale, "receipt.check")} onPress={() => void client.reconcile()} colors={colors} compact
        disabled={state.status !== "connected"} />
      {item.state === "unknown" && <Action label={mobileMessage(locale, "task.clearReceipt")} onPress={() => Alert.alert(
        mobileMessage(locale, "task.clearReceiptTitle"), mobileMessage(locale, "task.clearReceiptBody"),
        [{ text: mobileMessage(locale, "task.keepChecking"), style: "cancel" }, { text: mobileMessage(locale, "common.verifyClear"), onPress: () => {
          void client.dismissUnconfirmed(item.operationId).catch((error) => setLocalError(errorText(error)));
        } }]
      )} colors={colors} compact disabled={state.status !== "connected"} />}
    </View>)}
    {localError && <Banner text={localError} colors={colors} />}
    {composerNotice && <View accessibilityLiveRegion="polite"
      style={[styles.connectionNotice, { backgroundColor: colors.brandBackground, borderColor: colors.accent }]}>
      <Text style={[styles.caption, styles.fill, { color: colors.ink }]}>{composerNotice}</Text>
      <Pressable accessibilityRole="button" accessibilityLabel={mobileMessage(locale, "composer.dismissNotice")} onPress={() => setComposerNotice("")}
        style={styles.inlineTouchAction}><Text style={[styles.caption, { color: colors.accent }]}>{mobileMessage(locale, "common.dismiss")}</Text></Pressable>
    </View>}
    {queueEdit && <View style={[styles.queueEditBanner, { borderColor: colors.border, backgroundColor: colors.brandBackground }]}>
      <Text style={[styles.caption, styles.fill, { color: colors.ink }]}>
        {mobileMessage(locale, queueEdit.lease.hasEncodedQuote ? "composer.editingEncodedQuote"
          : queueEdit.lease.hasStructuredInput ? "composer.editingStructured" : "composer.editing")}
      </Text>
      {queueDirectoryControls && <Action label={mobileMessage(locale, "composer.referenceWorkspace")} colors={colors} compact
        disabled={state.status !== "connected" || state.busy} onPress={() => { Keyboard.dismiss(); setWorkspaceMentionsVisible(true); }} />}
      <Action label={mobileMessage(locale, "composer.cancelEdit")} colors={colors} compact disabled={state.status !== "connected" || state.busy}
        onPress={cancelQueueEdit} />
    </View>}
    {inputHandoffApi && !conversationShare.active && <MobileInputHandoffPanel api={inputHandoffApi} colors={colors} locale={locale}
      onOpenWindow={target => onRemoteDesktop(target.peer.targetDeviceId, target)} />}
    {partnerRead.partner?.lifecycle === "paused" && <Text accessibilityLiveRegion="polite" style={[readingSurface, { color: colors.muted }]}>{partnerResumeMessages(locale).paused}</Text>}
    {partnerRead.partner && partnerWorkingStatus && !conversationShare.active && interactions.length === 0
      && <View style={[styles.partnerWorkingFrame, { backgroundColor: colors.surface }]}>
        <MobilePartnerWorkingStatus key={partnerWorkingStatus.turnKey} status={partnerWorkingStatus} transport={client.partnerWorkingTransport()}
          partner={partnerRead.partner} locale={locale} colors={colors} />
      </View>}
    {state.taskSource?.kind !== "joined" && <MobileTaskActivityBanner sessionId={state.selectedId} />}
    {!conversationShare.active && interactions.length === 0 && <MobileTaskPullRequestStrip pullRequests={session?.codeHostPullRequests}
      colors={colors} locale={locale} onOpenError={failure => setLocalError(errorText(failure))} />}
    {taskShortcuts.minimized && <MobileMinimizedShortcutBar {...taskShortcuts.minimized} colors={colors} locale={locale} />}
    {conversationShare.active ? <MobileConversationShareBar count={conversationShare.selectedIds.length}
      allSelected={conversationShare.allSelected} busy={conversationShare.busy} locale={locale} colors={colors}
      screenshotTriggered={conversationShare.screenshotTriggered}
      selectionInHeader
      onCancel={conversationShare.cancel} onToggleAll={conversationShare.toggleAll} onShare={() => void conversationShare.share()} />
      : headerRole.role === "worker" ? <View style={[styles.composer, { borderColor: colors.border, backgroundColor: colors.surface }]}>
        <Text style={{ color: colors.muted }}>{mobileCollaborationCopy(locale).readOnly}</Text>
        <Action label={mobileCollaborationCopy(locale).lead} colors={colors} disabled={!collaborationApi || state.busy}
          onPress={() => { if (collaborationApi) void collaborationApi.load(new AbortController().signal).then(view => collaborationApi.openLead(view, new AbortController().signal)).catch(failure => setLocalError(errorText(failure))); }} />
      </View> : interactions.length > 0 ? <View style={[styles.interactionAwaiting, { borderColor: colors.border, backgroundColor: colors.brandBackground }]}>
      <View style={styles.fill}>
        <Text style={[styles.caption, { color: colors.muted }]}>{interactions.length === 1
          ? mobileMessage(locale, "task.taskNeedsResponse")
          : mobileMessage(locale, "task.requestsNeedResponse", { count: interactions.length })}</Text>
        <Text style={[styles.label, { color: colors.ink }]} numberOfLines={1}>{activeInteraction
          ? mobileInteractionTitle(activeInteraction, locale) : mobileMessage(locale, "task.openRequest")}</Text>
      </View>
      <Action label={mobileMessage(locale, "task.openRequest")} colors={colors} compact
        disabled={interactionReceipt?.taskJoinId !== undefined}
        onPress={() => setInteractionVisible(true)} />
    </View> : <View style={[styles.composer, { borderColor: colors.border, backgroundColor: colors.surface }]}>
      {partnerRead.partner && <Action label={[partnerRead.partner.capabilities.modelChain[0]?.modelId,
        mobileMessage(locale, partnerRead.partner.capabilities.permissionMode === "ask" ? "partnerProfile.ask"
          : partnerRead.partner.capabilities.permissionMode === "acceptEdits" ? "controls.permission.edits" : partnerRead.partner.capabilities.permissionMode === "auto" ? "partnerProfile.auto" : "controls.permission.full"),
        ...(partnerRead.partner.capabilities.planMode ? [mobileMessage(locale, "partnerProfile.plan")] : [])].filter(Boolean).join(" · ")}
        colors={colors} compact disabled={!partnerProfileTransport || state.busy || attachmentBusy || voice.busy}
        onPress={openRuntimeControls} />}
      <View accessible accessibilityRole="adjustable" accessibilityLabel={mobileMessage(locale, "composer.heightLabel")}
        accessibilityHint={mobileMessage(locale, "composer.heightHint")}
        accessibilityActions={[{ name: "increment", label: mobileMessage(locale, "composer.heightIncrease") },
          { name: "decrement", label: mobileMessage(locale, "composer.heightDecrease") },
          { name: "activate", label: mobileMessage(locale, "composer.heightAutomaticAction") }]}
        accessibilityValue={{ min: composerBounds.minimumHeight, max: composerBounds.maximumHeight,
          now: Math.round(composerHeight.visibleHeight), text: composerHeight.mode === "automatic"
            ? mobileMessage(locale, "composer.heightAutomatic")
            : mobileMessage(locale, "composer.heightManual", { height: Math.round(composerHeight.visibleHeight) }) }}
        onAccessibilityAction={(event) => {
          const direction = event.nativeEvent.actionName === "increment" ? "increase"
            : event.nativeEvent.actionName === "decrement" ? "decrease" : "automatic";
          setComposerManualHeight(accessibleComposerHeight({
            currentHeight: composerHeight.visibleHeight,
            direction,
            bounds: composerBounds
          }));
        }}
        style={styles.composerResizeHandle} {...composerResizeResponder.panHandlers}>
        <View style={[styles.composerGrabber, { backgroundColor: colors.border }]} />
      </View>
      {!queueEdit && (taskStop || voice.available || voice.checking || voice.busy || sessionMentionControls || workspaceMentionControls || catalogMentionControls
        || attachmentControls || composerOwnerReady || draft.mentions.length > 0 || draft.atoms.length > 0
        || draft.attachments.length > 0) && <View style={styles.composerTools}>
        {!stopInSendSlot && stopAction}
        {(voice.available || voice.checking || voice.busy) && <MobileVoiceAction voice={voice} colors={colors} locale={locale}
          disabled={!composerOwnerReady || state.busy || composerOperationPending || attachmentBusy
            || state.status !== "connected"} />}
        {sessionMentionControls && <Action label={mobileMessage(locale, "composer.referenceTask")} colors={colors} compact
          disabled={state.status !== "connected" || state.busy || composerOperationPending || voice.busy || !composerOwnerReady
            || draft.mentions.filter((mention) => mention.kind === "session").length >= 8}
          onPress={() => {
            setNativeTreeVisible(false);
            setContextVisible(false);
            setRuntimeControlsVisible(false);
            setWorkspaceMentionsVisible(false);
            setCatalogMentionsVisible(false);
            setSessionMentionError("");
            setSessionMentionsVisible(true);
          }} />}
        {workspaceMentionControls && <Action label={mobileMessage(locale, "composer.referenceWorkspace")} colors={colors} compact
          disabled={state.status !== "connected" || state.busy || composerOperationPending || voice.busy || !composerOwnerReady}
          onPress={() => {
            setNativeTreeVisible(false);
            setContextVisible(false);
            setRuntimeControlsVisible(false);
            setSessionMentionsVisible(false);
            setCatalogMentionsVisible(false);
            setSessionMentionError("");
            setWorkspaceMentionsVisible(true);
          }} />}
        {catalogMentionControls && <Action
          label={mobileMessage(locale, catalogMentionControls.policy.resources && catalogMentionControls.policy.artifacts
            ? "composer.referenceResourceArtifact"
            : catalogMentionControls.policy.resources ? "composer.referenceResource" : "composer.referenceArtifact")}
          colors={colors} compact disabled={state.status !== "connected" || state.busy || composerOperationPending || voice.busy || !composerOwnerReady}
          onPress={() => {
            setNativeTreeVisible(false);
            setContextVisible(false);
            setRuntimeControlsVisible(false);
            setSessionMentionsVisible(false);
            setSessionMentionError("");
            setWorkspaceMentionsVisible(false);
            setCatalogMentionsVisible(true);
          }} />}
        <Action label={mobileMessage(locale, "composer.pasteText")} colors={colors} compact
          disabled={!composerPasteEditable}
          onPress={() => void pasteClipboardText()} />
        {attachmentControls && <Action label={mobileMessage(locale, attachmentBusy ? "common.selecting" : "composer.attach")}
          colors={colors} compact
          disabled={!composerAvailable || state.busy || composerOperationPending || voice.busy || attachmentBusy || !composerOwnerReady
            || draft.attachments.length >= attachmentControls.policy.maximumItems}
          onPress={() => void addAttachments("picker")} />}
        {attachmentControls && mobilePhotoLibrarySupported(attachmentControls.policy) && <Action label={mobileMessage(locale, "composer.photos")}
          colors={colors} compact
          disabled={!composerAvailable || state.busy || composerOperationPending || voice.busy || attachmentBusy || !composerOwnerReady
            || draft.attachments.length >= attachmentControls.policy.maximumItems}
          onPress={openPhotoLibrary} />}
        {attachmentControls && mobileCameraCaptureSupported(attachmentControls.policy) && <Action label={mobileMessage(locale, "composer.takePhoto")}
          colors={colors} compact
          disabled={!composerAvailable || state.busy || composerOperationPending || voice.busy || attachmentBusy || !composerOwnerReady
            || draft.attachments.length >= attachmentControls.policy.maximumItems}
          onPress={() => void addAttachments("camera")} />}
        {draft.mentions.length > 0 && <ScrollView horizontal keyboardShouldPersistTaps="handled"
          contentContainerStyle={styles.mentionChips} showsHorizontalScrollIndicator={false}>
          {draft.mentions.map((mention) => <Pressable key={mention.mentionId}
            accessibilityRole="button" accessibilityLabel={mobileMessage(locale, "composer.removeReference", {
              kind: mobileMessage(locale, mention.kind === "session" ? "composer.kind.task"
                : mention.kind === "workspace" ? mention.directory ? "composer.kind.directory" : "composer.kind.file"
                  : mention.kind === "resource" ? "composer.kind.resource" : "composer.kind.artifact"),
              label: mention.displayText
            })}
            accessibilityHint={mobileMessage(locale, "composer.removeReferenceHint.task")}
            disabled={state.status !== "connected" || state.busy || composerOperationPending || voice.busy}
            onPress={() => removeComposerMention(mention.mentionId)}
            style={[styles.mentionChip, { borderColor: colors.border, backgroundColor: colors.brandBackground },
              (state.status !== "connected" || state.busy || composerOperationPending || voice.busy) && styles.disabled]}>
            <Text style={[styles.mentionChipText, { color: colors.ink }]} numberOfLines={1}>{draft.text.slice(mention.start, mention.end)} ×</Text>
          </Pressable>)}
        </ScrollView>}
        <MobileComposerAtomChips atoms={draft.atoms} colors={colors} locale={locale}
          disabled={state.status !== "connected" || state.busy || composerOperationPending || voice.busy || attachmentBusy || !composerOwnerReady}
          onOpen={setComposerAtomId} />
      </View>}
      {!queueEdit && <MobileAttachmentTray attachments={draft.attachments} colors={colors} locale={locale}
        imageMetadataOnly={attachmentControls?.policy.imageMetadataOnly}
        disabled={!composerAvailable || state.busy || composerOperationPending || voice.busy || attachmentBusy || !composerOwnerReady}
        busy={state.busy || composerOperationPending || voice.busy || attachmentBusy}
        pendingCount={pastedImageCount}
        onPreview={(attachmentId) => void openImageEditor(attachmentId)} onRemove={removeAttachment} />}
      <MobileRuntimeCommandPalette visible={runtimeCommandPaletteVisible} locale={locale}
        query={runtimeCommandActivation?.query ?? ""} items={runtimeCommandResults.items}
        selectedIndex={selectedRuntimeCommandIndex} status={runtimeCommandPaletteStatus}
        error={runtimeCommandLoadMatches ? runtimeCommandLoad.error : undefined}
        runtimeAvailable={runtimeCommandControls !== undefined}
        disabled={runtimeCommandCommitting}
        checkingDraft={currentRuntimeCommandDraftLease === undefined}
        colors={colors} onClose={dismissRuntimeCommandPalette}
        onRefresh={loadRuntimeCommandCatalog} onRetry={loadRuntimeCommandCatalog}
        onSelect={(candidate) => { void commitRuntimeCommand(candidate); }} />
      {pairedReady && pairedNotice && <View style={styles.queueCard}>
        <Text accessibilityLiveRegion="polite" style={{ color: colors.ink }}>{pairedLabels[pairedNotice.kind]}</Text>
        {pairedNotice.kind === "conflict" && <View style={styles.queueActions}>
          <Action compact colors={colors} label={pairedLabels.push} onPress={() => pairedNotice.resolve("push")} />
          <Action compact colors={colors} label={pairedLabels.pull} onPress={() => pairedNotice.resolve("pull")} />
        </View>}
      </View>}
      {draft.todoQuote && !queueEdit && <View style={[styles.queueCard, { backgroundColor: colors.surface, borderColor: colors.border }]}>
        <Text style={{ color: colors.ink }}>{draft.todoQuote.title}</Text><Action label={mobileMessage(locale, 'common.close')} colors={colors} compact disabled={!composerOwnerReady || state.busy || voice.busy}
          onPress={() => { const { todoQuote: _todo, ...next } = composerDraftRef.current; if (draftIdentityRef.current) saveNormalDraft(next, draftIdentityRef.current); }} />
      </View>}
      {draft.replyQuote && !queueEdit && <View style={[styles.queueCard, { backgroundColor: colors.surface, borderColor: colors.border }]}>
        <Text style={[styles.caption, { color: colors.ink }]} numberOfLines={3}>{draft.replyQuote.excerpt || (locale === 'zh-CN' ? '仅附件消息' : 'Attachment-only message')}</Text>
        <Action label={mobileMessage(locale, 'common.close')} colors={colors} compact disabled={!composerOwnerReady || state.busy || voice.busy}
          onPress={() => { const { replyQuote: _quote, ...next } = composerDraftRef.current; if (draftIdentityRef.current) saveNormalDraft(next, draftIdentityRef.current); }} />
      </View>}
      <View style={styles.composerRow}>
        {queueEdit ? <TextInput ref={queueInputRef} accessibilityLabel={mobileMessage(locale, "composer.queuedInput")} multiline
          value={composerOwnerReady ? draft.text : ""} selection={composerSelection}
          maxLength={mobileComposerNativeInputMaximumCharacters}
          onSelectionChange={(event) => {
            const nextSelection = boundedComposerSelection(event.nativeEvent.selection, composerDraftRef.current.text.length);
            composerSelectionRef.current = nextSelection;
            setComposerSelection(nextSelection);
          }}
          onChangeText={(value) => {
            if (queueEditRef.current !== queueEdit) return;
            const previous = composerDraftRef.current;
            const splice = mobileQueueTextSplice(previous.text, value, composerSelectionRef.current);
            if (!splice) return;
            const next = { ...plainTextMobileComposerDraft(value), mentions: retainedQueueRanges(previous.mentions, [splice]) };
            if (queueEdit.textSplices.length <= maximumMobileQueueTextEditSplices) queueEdit.textSplices.push(splice);
            composerDraftRef.current = next;
            setDraft(next);
          }}
          onContentSizeChange={(event) => setComposerContentHeight(Math.max(
            composerMinimumInputHeight,
            Math.ceil(event.nativeEvent.contentSize.height)
          ))}
          scrollEnabled={composerHeight.scrollEnabled}
          editable={state.status === "connected" && !state.busy && !composerOperationPending && composerOwnerReady}
          placeholder={mobileMessage(locale, "composer.editQueued")}
          placeholderTextColor={colors.muted}
          style={[styles.composerInput, { color: colors.ink, height: composerHeight.visibleHeight }]} />
          : <MobileComposerRichInput key={`task-rich-${draftIdentityKey ?? "none"}`}
            ref={composerInputRef} accessibilityLabel={mobileMessage(locale, "composer.taskMessage")}
            testID={composerOwnerReady && composerPasteEditable ? "task.composer.editor" : undefined}
            commandPaletteOpen={runtimeCommandPaletteVisible}
            holdToTalk={{
              enabled: voiceSurfaceActive && composerPasteEditable && !workerReadOnly && !partnerCall?.active
                && !composerComposing && !unknown && interactions.length === 0 && !drawerMounted && !messageActionsVisible
                && !taskActionsVisible && !quoteSelection && state.status === "connected",
              onText: (action, text) => {
                const owner = draftIdentityRef.current;
                if (!taskMountedRef.current || !owner || mobileComposerDraftIdentityKey(owner) !== draftIdentityKey
                  || client.taskDraftProfileId() !== owner.profileId || client.state.selectedId !== owner.sessionId
                  || workerReadOnly || queueEditRef.current || !emptyHoldToTalkDraft(composerDraftRef.current)) return;
                saveNormalDraft(plainTextMobileComposerDraft(text), owner);
                if (action === "send" && composerPasteEditableRef.current && client.state.status === "connected"
                  && !client.state.busy) void submitComposer();
                if (action === "edit") composerInputRef.current?.focus();
              }
            }}
            draft={composerOwnerReady ? draft : emptyMobileComposerDraft()}
            editable={composerPasteEditable || retainedComposerEditable} height={composerHeight.visibleHeight} locale={locale}
            maxHeight={composerBounds.maximumHeight} ownerKey={`task\u001f${draftIdentityKey ?? "none"}`}
            placeholder={partnerRead.partner?.lifecycle === "paused" ? partnerResumeMessages(locale).paused : mobileMessage(locale, composerOwnerReady ? "composer.placeholder" : "composer.restoring")}
            selection={composerOwnerReady ? composerSelection : { start: 0, end: 0 }} theme={composerTheme}
            onEdit={(result, sourceDraft) => {
              const identity = draftIdentityRef.current;
              if (!identity || queueEditRef.current || (!composerPasteEditableRef.current
                && !(retainedComposerEditable && client.canEditRetainedTaskDraft?.()))
                || composerDraftRef.current !== sourceDraft) {
                setLocalError(mobileMessage(locale, "composer.returnActive"));
                return;
              }
              composerDraftRef.current = result.draft;
              composerSelectionRef.current = result.selection;
              setDraft(result.draft);
              setComposerSelection(result.selection);
              saveEditedTaskDraft(identity, result.draft);
            }}
            onError={setLocalError}
            onBlur={() => {
              composerFocusedRef.current = false;
              composerComposingRef.current = false;
              setComposerFocused(false);
              setComposerComposing(false);
              setRuntimeCommandDraftLease(undefined);
            }}
            onCommandPaletteKey={handleRuntimeCommandPaletteKey}
            onCompositionChange={(composing) => {
              composerComposingRef.current = composing;
              setComposerComposing(composing);
              if (composing) setRuntimeCommandDraftLease(undefined);
            }}
            onFocus={() => {
              composerFocusedRef.current = true;
              setComposerFocused(true);
            }}
            onHeightChange={(nextHeight) => setComposerContentHeight(Math.max(composerMinimumInputHeight, nextHeight))}
            onOpenAtom={setComposerAtomId}
            onPasteImages={(request) => { void pasteClipboardImages(request); }}
            onPasteImagesCancel={cancelClipboardImagePaste}
            onPasteImagesStart={startClipboardImagePaste}
            onPasteText={(request) => { void pasteClipboardText(request); }}
            onSelectionChange={(nextSelection, sourceDraft) => {
              if (composerDraftRef.current !== sourceDraft) return;
              composerSelectionRef.current = nextSelection;
              setComposerSelection(nextSelection);
            }} />}
        {stopInSendSlot ? stopAction : <Action label={mobileMessage(locale, state.busy || appCommandRunning
          ? queueEdit ? "common.saving" : "common.sending"
          : queueEdit ? "composer.saveEdit" : "composer.send")} colors={colors} compact
          disabled={!composerOwnerReady || (!draft.text.trim() && (queueEdit !== undefined || draft.attachments.length === 0))
            || (!queueEdit && unknown) || attachmentBusy || voice.busy || state.busy || composerOperationPending
            || (queueEdit ? state.status !== "connected" : !composerAvailable)}
          onPress={() => void submitComposer()} />}
        {state.taskSource?.kind === "joined" && <Action label={mobileTaskSharingCopy(locale).steer} colors={colors} compact
          disabled={!composerOwnerReady || !draft.text.trim() || unknown || attachmentBusy || state.busy || state.status !== "connected"}
          onPress={() => void submitComposer(QueueDeliveryMode.STEER)} />}
      </View>
    </View>}
    </View>
    </MobileKeyboardAvoidingView>
    {newTaskInSystemBar && !conversationShare.active && !drawerMounted && <View testID="task.system-bar.new"
      style={{ position: "absolute", right: 12 - safeArea.right, bottom: 12, zIndex: 20 }}>
      <MobileTaskHeaderButtons colors={colors} buttons={[{ id: "new", label: mobileMessage(locale, "common.new"), symbol: "square.and.pencil",
        disabled: navigationBusy || !canOpenMobileNewTask(state) || attachmentBusy || voice.busy,
        onPress: () => { if (AppState.currentState === "active") requestTaskHomeNavigation({ kind: "new-task" }, false); } }]} />
    </View>}
    {conversationShare.snapshot && <MobileConversationShareRenderer key={conversationShare.snapshot.leaseId}
      ref={conversationShare.rendererRef} snapshot={conversationShare.snapshot} colors={conversationShareColors}
      width={Math.max(280, Math.min(homeLayout.detailWidth, 720))} dark={parseInt(colors.background.slice(1, 3), 16) < 128} />}
    <MobilePhotoLibrarySheet visible={photoLibraryLease !== undefined} locale={locale}
      ownerKey={photoLibraryLease?.controls.surfaceOwnerKey}
      maximumSelection={Math.max(0, (photoLibraryLease?.controls.policy.maximumItems ?? 0)
        - draft.attachments.length)}
      colors={colors} library={mobilePhotoLibrary}
      onAdd={addPhotoLibraryAssets} onClose={closePhotoLibrary} />
    {imageEditorLease && <MobileImageLightbox session={imageEditorLease.session} locale={locale}
      onOutputAction={async (action, decoded, rendered, signal) => {
        setComposerNotice("");
        setLocalError("");
        try {
          const message = await performMobileImageOutput(imageEditorLease.session, action, decoded, rendered, signal, locale);
          if (!signal.aborted && taskMountedRef.current && imageEditorLeaseRef.current === imageEditorLease) {
            setComposerNotice(message);
          }
          return message;
        } catch (failure) {
          if (!signal.aborted && taskMountedRef.current) setLocalError(errorText(failure));
          throw failure;
        }
      }}
      onNativeActivityChange={(active) => { attachmentNativeActivityRef.current = active; }}
      onClose={closeImageEditor} onSave={saveImageEditor} />}
    {imageGallery.view && <MobileImageLightbox key={imageGallery.view.descriptor.leaseId}
      session={imageGallery.view.session} locale={locale}
      gallery={{
        descriptor: imageGallery.view.descriptor, pageIndex: imageGallery.view.pageIndex, pageKey: imageGallery.view.pageKey,
        ...(imageGallery.view.preview ? { preview: imageGallery.view.preview } : {}),
        ...(imageGallery.view.adjacentPreviews ? { adjacentPreviews: imageGallery.view.adjacentPreviews } : {}),
        busy: imageGallery.view.busy,
        ...(imageGallery.view.failed ? { error: mobileMessage(locale, "image.previewFailed") } : {}),
        onRetry: imageGallery.retry, onNativeFailed: imageGallery.nativeFailed, onPreviewFailed: imageGallery.previewFailed,
        onNavigate: imageGallery.navigate,
        onAddOriginal: imageGallery.addOriginal,
        onShareOriginal: imageGallery.shareOriginal,
        onDecoded: imageGallery.decoded
      }}
      onOutputAction={async (action, decoded, rendered, signal) => {
        setComposerNotice("");
        setLocalError("");
        try {
          const view = imageGallery.view;
          if (!view?.session || view.busy || view.failed) throw new Error(mobileMessage(locale, "task.error.galleryClosed"));
          const message = await performMobileImageOutput(view.session, action, decoded, rendered, signal, locale);
          if (!signal.aborted && taskMountedRef.current) setComposerNotice(message);
          return message;
        } catch (failure) {
          if (!signal.aborted && taskMountedRef.current) setLocalError(errorText(failure));
          throw failure;
        }
      }}
      onNativeActivityChange={(active) => { attachmentNativeActivityRef.current = active; }}
      onClose={imageGallery.close} onSave={imageGallery.save} />}
    <FilePreviewModal colors={colors} preview={state.timelinePreview} busy={false}
      onQuoted={() => {
        const identity = draftIdentityRef.current;
        const saved = identity && mobileComposerDrafts.readSync(identity);
        if (!saved) return;
        const queue = queueEditRef.current;
        if (queue) { const updated = { ...queue, stashedDraft: saved }; queueEditRef.current = updated; setQueueEdit(updated); }
        else { composerDraftRef.current = saved; setDraft(saved); composerSelectionRef.current = { start: saved.text.length, end: saved.text.length }; setComposerSelection(composerSelectionRef.current); }
        setTimelinePreviewSource(undefined); client.closeTimelinePreview();
        setTimeout(() => { if (taskMountedRef.current && AppState.currentState === "active" && draftIdentityRef.current
          && mobileComposerDraftIdentityKey(draftIdentityRef.current) === mobileComposerDraftIdentityKey(identity!)) composerInputRef.current?.focus(); }, 0);
      }}
      sharing={fileShareBusy} shareProgress={fileShareProgress}
      onShare={timelinePreviewSource ? () => shareTimelineArtifact(timelinePreviewSource) : undefined}
      backLabel={mobileMessage(locale, "preview.taskTitle")}
      backAccessibilityLabel={mobileMessage(locale, "common.backTo", { label: mobileMessage(locale, "preview.taskTitle") })}
      loadingLabel={mobileMessage(locale, "preview.verifyingTimeline")} locale={locale}
      onClose={() => {
        setTimelinePreviewSource(undefined);
        client.closeTimelinePreview();
      }} />
    <MobileActionSheet visible={(state.status === "connected" || state.status === "offline") && messageActionsVisible}
      items={messageActionItems} colors={colors} locale={locale}
      onClose={() => setMessageActionsVisible(false)} onAction={runMessageAction} />
    <MobileCommandHelpSheet visible={state.status === "connected" && commandHelpItems !== undefined} items={commandHelpItems ?? []} locale={locale}
      colors={colors} onClose={() => setCommandHelpItems(undefined)} />
    <MobileQuoteSelectionSheet lease={state.status === "connected" ? quoteSelection?.lease : undefined} locale={locale}
      colors={colors} busy={state.busy || voice.busy}
      onClose={() => setQuoteSelection(undefined)} onAdd={addSelectedQuote}
      onAskSideChat={sideChatControls?.canOpen ? askInSideChat : undefined} />
    <MobileActionSheet visible={sideChatsVisible && sideChatControls !== undefined && sideChatsOwner.current === sideChatControls.surfaceOwnerKey}
      items={(sideChatControls?.children ?? []).map((child) => ({ id: child.sessionId, label: child.displayName, disabled: state.busy }))}
      colors={colors} locale={locale} onClose={() => setSideChatsVisible(false)} onAction={(id) => {
        const current = client.taskSideChatControls();
        const captured = sideChatsOwner.current;
        sideChatsOwner.current = undefined;
        if (!taskMountedRef.current || AppState.currentState !== "active" || !captured || current?.surfaceOwnerKey !== captured
          || !current.children.some(child => child.sessionId === id)) return;
        void client.select(id).catch((failure) => { if (taskMountedRef.current) setLocalError(errorText(failure)); });
      }} />
    <MobileTaskRenameSheet visible={renameTask !== undefined && renameTask.ownerKey === headerSourceKey
      && state.status === "connected" && headerRole.role !== undefined && !workerReadOnly && !partnerIdentity.partner}
      ownerKey={renameTask?.ownerKey} name={renameTask?.name ?? ""} busy={state.busy || attachmentBusy || voice.busy}
      colors={colors} locale={locale} isCurrent={taskMetadataCurrent} onClose={() => setRenameTask(undefined)}
      onSuggest={(key, signal) => client.suggestTaskTitle(key, signal)}
      onConfirm={(key, name) => {
        if (session) mutateTaskMetadata(key, () => client.renameSession(session.sessionId, name));
      }} />
    <MobileTaskDerivationSheet kind="clone" visible={cloneVisible}
      controls={cloneControls ? { ...cloneControls, canDerive: cloneControls.canClone } : undefined} locale={locale} colors={colors}
      busy={state.busy || attachmentBusy || voice.busy} onClose={() => setCloneVisible(false)}
      onSubmit={(key, name, signal) => client.cloneTask(key, name, signal)}
      onOpen={(id) => { setCloneVisible(false); void client.select(id).catch((error) => {
        if (taskMountedRef.current) setLocalError(errorText(error));
      }); }} onError={setLocalError} />
    <MobileTaskDerivationSheet kind="fork" visible={forkEventId !== undefined}
      controls={forkControls ? { ...forkControls, canDerive: forkControls.canFork, restoreInput: forkControls.source.restoreInput } : undefined}
      locale={locale} colors={colors} busy={state.busy || attachmentBusy || voice.busy} onClose={() => setForkEventId(undefined)}
      readSourceModel={(key, signal) => client.readMessageForkSource(key, forkEventId!, signal)}
      onSubmit={(key, name, signal, destination) => client.forkTaskMessage(key, forkEventId!, name, signal, destination)}
      onOpen={(id) => { setForkEventId(undefined); void client.select(id).catch((error) => {
        if (taskMountedRef.current) setLocalError(errorText(error));
      }); }} onError={setLocalError} />
    <MobileMessageRewindSheet visible={rewindEventId !== undefined} controls={rewindControls} locale={locale} colors={colors}
      busy={state.busy || attachmentBusy || voice.busy || queueEdit !== undefined} onClose={() => setRewindEventId(undefined)}
      onLoad={(key, eventId, signal) => client.loadTaskMessageRewindPreview(key, eventId, signal)}
      onCommit={(preview, mode, signal) => client.commitTaskMessageRewind(preview, mode, signal)}
      onCheckOperation={async () => {
        await client.reconcile();
        return !client.state.pending.some((value) => value.sessionId === state.selectedId
          && (value.kind === "session-rewind" || value.kind === "workspace-rewind"));
      }} onError={setLocalError} />
    <MobileComposerAtomSheet atom={state.status === "connected"
      ? draft.atoms.find((atom) => atom.atomId === composerAtomId) : undefined}
      colors={colors} locale={locale} busy={state.busy || voice.busy || attachmentBusy || !composerOwnerReady || queueEdit !== undefined}
      onClose={() => setComposerAtomId(undefined)} onSavePaste={savePastedTextAtom} onRemove={removeComposerAtom} />
    <MobileInteractionSheet visible={!workerReadOnly && interactionVisible && interactions.length > 0} locale={locale}
      voiceTransport={voiceTransport} speakerFilter={useTaskSpeakerFilter} onOpenReference={openQuestionReference}
      allowPlanEdit={state.taskSource?.kind !== "joined"}
      profileId={taskDraftProfileId} interactions={interactions} selectedId={activeInteractionId}
      busy={state.busy || interactionReceipt?.taskJoinId !== undefined} colors={colors}
      responseReceipt={interactionReceipt && interactionReceipt.taskJoinId === undefined ? {
        operationId: interactionReceipt.operationId, state: interactionReceipt.state,
        check: (interaction, operationId) => client.checkTaskInteractionOperation(interaction, operationId)
      } : undefined}
      onSelect={setSelectedInteractionId} onMinimize={() => setInteractionVisible(false)}
      onResolve={async (interaction, submission) => {
        const completed = await resolveDisplayedInteraction?.(interaction, submission) ?? false;
        if (completed) setInteractionVisible(true);
        return completed;
      }}
      onDismiss={async (interaction) => {
        const completed = await client.dismissInteraction(interaction.interactionId);
        if (completed) setInteractionVisible(true);
        return completed;
      }}
      onError={setLocalError} />
    {partnerHome && <MobilePartnerHomeSheet key={partnerHome.api.ownerKey} api={partnerHome.api} partnerId={partnerHome.partnerId} revision={partnerHome.revision}
      inputHandoff={partnerHome.inputHandoff}
      locale={locale} colors={colors} newRequestId={randomUUID} onClose={() => setPartnerHome(undefined)} onChanged={sessionId => {
        void client.refresh().then(() => client.select(sessionId)).then(() => setPartnerHome(undefined)).catch(() => setLocalError(mobileMessage(locale, "partnerProfile.failed")));
      }} />}
    {partnerGlanceApi && partnerIdentity.partner && <MobilePartnerGlanceSheet key={JSON.stringify([partnerGlanceApi.ownerKey, partnerIdentity.partner.partnerId])} api={partnerGlanceApi} partnerId={partnerIdentity.partner.partnerId}
      workspaceOwner={session && session.sessionId === partnerIdentity.partner.canonicalSessionId && session.targetId === partnerIdentity.partner.homeTargetId
        && session.nativeBinding?.runtimeGeneration ? { partnerId: partnerIdentity.partner.partnerId, profileVersion: partnerIdentity.partner.profileVersion,
          sessionId: session.sessionId, sessionGeneration: session.nativeBinding.runtimeGeneration, targetId: session.targetId } : undefined}
      homeApi={partnerGlanceHomeApi} preferences={partnerGlancePreferences}
      preferenceOwner={state.saved.some(profile => profile.profileId === state.activeProfileId) ? mobileHomeSourceKey(state) : undefined}
      memoryFactory={partnerRead.ready && partnerRead.partner?.partnerId === partnerIdentity.partner.partnerId
        && partnerProfileTransport?.ownerKey === partnerGlanceApi.ownerKey ? () => {
          const partner = partnerRead.partner;
          return partner && client.partnerConversationTransport()?.ownerKey === partnerGlanceApi.ownerKey
            ? client.partnerMemoryEditor(partner, partnerGlanceApi.ownerKey) : undefined;
        } : undefined}
      onManageMemory={() => {
        if (AppState.currentState !== "active" || client.state.status !== "connected" || !partnerRead.ready || !partnerRead.partner
          || partnerRead.partner.partnerId !== partnerIdentity.partner?.partnerId || client.partnerConversationTransport()?.ownerKey !== partnerGlanceApi.ownerKey
          || client.partnerProfileTransport()?.ownerKey !== partnerGlanceApi.ownerKey) return;
        setPartnerLearningEntry({ owner: partnerGlanceApi.ownerKey, destination: "memory", source: "workspace" });
        setPartnerSettingsOwner(partnerGlanceApi.ownerKey);
      }}
      name={partnerIdentity.partner.displayName} visible={partnerGlanceOwner === partnerConversationTransport?.ownerKey} snapshot={state.owner}
      colors={colors} locale={locale} onClose={() => setPartnerGlanceOwner(undefined)}
      onHomeSettings={() => { const partner = partnerIdentity.partner, api = client.partnerHomeApi(); if (api && partner && client.partnerConversationTransport()?.ownerKey === partnerGlanceApi.ownerKey)
        setPartnerHome({ api, partnerId: partner.partnerId, revision: partner.revision, inputHandoff: partner.capabilities.inputHandoff ?? true }); }}
      onOpenTask={sessionId => { if (client.partnerConversationTransport()?.ownerKey === partnerGlanceApi.ownerKey) void client.select(sessionId).catch(failure => setLocalError(errorText(failure))); }}
    />}
    <MobilePartnerProfileSheet visible={partnerSettingsVisible} partner={offlineOutputsShell?.partner ?? partnerRead.partner ?? client.partnerProfileContinuationPartner()}
      wallpaper={partnerSettingsVisible && partnerWallpapers.supported && !offlineOutputsShell
        && wallpaperPartnerId && partnerRead.partner?.partnerId === wallpaperPartnerId && <MobileWallpaperSettings
          key={JSON.stringify([partnerConversationTransport?.ownerKey, wallpaperPartnerId])}
          wallpaper={client.partnerWallpaper(wallpaperPartnerId)} colors={colors} locale={locale} foreground={voiceSurfaceActive} />}
      initialLearningDestination={partnerLearningEntry && partnerLearningEntry.owner === partnerSettingsOwner ? partnerLearningEntry.destination : undefined}
      transport={offlineOutputsShell?.transport ?? partnerProfileTransport} online={state.status === "connected"}
      memoryFactory={(partner, ownerKey) => client.partnerMemoryEditor(partner, ownerKey)}
      connectionsFactory={(partner, ownerKey) => client.partnerConnectionsEditor(partner, ownerKey)}
      skillsFactory={(partner, ownerKey) => client.partnerSkillsEditor(partner, ownerKey)}
      nightlyFactory={(partner, ownerKey) => client.partnerNightlyLearningEditor(partner, ownerKey)}
      onOpenHome={partner => { const api = client.partnerHomeApi(); if (api) setPartnerHome({ api, partnerId: partner.partnerId, revision: partner.revision, inputHandoff: partner.capabilities.inputHandoff ?? true }); }}
      deletionTransport={client.partnerDeletionTransport()}
      restartTransport={client.partnerRestartTransport()}
      resumeFactory={partner => client.partnerResumeEditor(partner, partnerProfileTransport?.ownerKey)}
      colors={colors} locale={locale} onClose={() => { setPartnerSettingsOwner(undefined); setPartnerLearningEntry(undefined); setPartnerOutputsShell(undefined); }}
      onSaved={() => partnerRead.retry()} onSearch={openConversationSearch} onOpenOutputError={setLocalError}
      onOutputsPageChange={open => {
        if (!open) { setPartnerOutputsShell(undefined); return; }
        const identity = client.partnerTaskOutputsShellIdentity();
        if (identity && partnerSettingsOwner && partnerRead.partner && partnerProfileTransport) {
          setPartnerOutputsShell({ identity, owner: partnerSettingsOwner, partner: partnerRead.partner, transport: partnerProfileTransport });
        }
      }} />
    <MobileConversationSearchSheet key={searchScope} visible={searchVisible} rows={displayRows} colors={colors} locale={locale}
      additional={delegatedControls && partnerIdentity.ready ? delegatedAffinity.orphanEntries.map((entry) => {
        const card = projectMobileDelegated(entry); return { itemKey: `delegated/${entry.key}`, sourceKey: entry.key, text: [card.title, card.assignment, card.summary, card.statusText, card.error].filter(Boolean).join("\n") };
      }) : undefined}
      hasEarlier={!state.historyEnd} loadingEarlier={state.historyBusy} canLoadEarlier={state.status === "connected"}
      onClose={() => {
        if (searchOwnerRef.current.scope !== searchScope || !searchOwnerRef.current.open) return;
        focusSearchHit(undefined);
        searchOwnerRef.current = { scope: searchScope, open: false };
        setSearchOwner(undefined);
      }} onFocus={focusSearchHit}
      onLoadEarlier={async () => { if (searchOwnerRef.current.scope === searchScope && searchOwnerRef.current.open) await client.older(); }} />
    <MobileRuntimeControlsSheet visible={!workerReadOnly && runtimeControlsVisible && runtimeControls !== undefined && partnerRead.ready && !partnerRead.partner} locale={locale}
      modelGroups={runtimeControls?.taskModelGroupSelectionAvailable && runtimeControlsVisible
        ? client.taskModelGroupTransport?.(runtimeControls.session.targetId, runtimeControls.favoritesAvailable !== false) : undefined}
      onWithdrawFailedModelSwitch={(key, generation, token) => client.withdrawFailedModelSwitch(key, generation, token)}
      onSetModelGroup={(key, choice) => client.setTaskModelGroup(key, choice)}
      providerUsageTransport={providerUsageTransport}
      controls={runtimeControls} busy={state.busy || runtimeControlPending || modelFavoritePending || attachmentBusy} colors={colors}
      onClose={() => setRuntimeControlsVisible(false)}
      onSetModel={(authorityKey, selection) => client.setTaskModel(authorityKey, selection)}
      onMutateFavorite={(surfaceOwnerKey, expectedRevision, change) => client.mutateTaskModelFavorite(
        surfaceOwnerKey,
        expectedRevision,
        change
      )}
      newFavoriteId={() => client.newModelFavoriteId()}
      onSetPermission={(authorityKey, mode) => client.setTaskPermission(authorityKey, mode)}
      onSetPlanMode={(authorityKey, enabled) => client.setTaskPlanMode(authorityKey, enabled)}
      onError={setLocalError} />
    <MobileContextSheet visible={contextVisible && (contextControls !== undefined || objectiveApi !== undefined || collaborationApi !== undefined)} locale={locale}
      memorySearch={memoryApi?.searchProviders && session?.nativeBinding && session.sessionId === state.selectedId && !workerReadOnly
        ? { api: memoryApi, sessionId: session.sessionId, runtimeGeneration: session.nativeBinding.runtimeGeneration,
          owner: JSON.stringify([memoryApi.ownerKey, session.sessionId, String(session.nativeBinding.runtimeGeneration)]) } : undefined}
      controls={contextControls} busy={state.busy || contextPending} colors={colors}
      objectiveApi={objectiveApi} onObjective={objectiveApi === undefined ? undefined : () => {
        if (draftIdentityRef.current) objectiveDraftLease.current = { identity: draftIdentityRef.current, draft: composerDraftRef.current, ownerKey: objectiveApi.ownerKey };
        setContextVisible(false); setObjectiveVisible(true);
      }}
      onCollaboration={collaborationApi ? () => { setContextVisible(false); setCollaborationVisible(true); } : undefined}
      onClose={() => setContextVisible(false)}
      onCompact={(authorityKey) => client.compactTaskContext(authorityKey)}
      onError={setLocalError} />
    <MobileCollaborationSheet visible={collaborationVisible && collaborationApi !== undefined} api={collaborationApi}
      storage={client.workerStorage?.()} colors={colors} dark={colors.dark} locale={locale}
      disabled={state.busy || attachmentBusy || voice.busy || state.pending.some(item => item.sessionId === state.selectedId && item.kind.startsWith("collaboration-"))}
      onClose={() => setCollaborationVisible(false)} onCheck={() => client.reconcile()} />
    <MobileObjectiveSheet visible={objectiveVisible && objectiveApi !== undefined} api={objectiveApi}
      readDefaults={(owner, signal) => client.readObjectiveDefaults(owner, undefined, signal)}
      colors={colors} dark={colors.dark} locale={locale} initialText={objectiveDraftLease.current?.draft.text.trim() ?? draft.text.trim()}
      disabled={state.busy || attachmentBusy || voice.busy || state.pending.some(item => item.sessionId === state.selectedId && item.kind.startsWith("objective-"))}
      onClose={() => { setObjectiveVisible(false); composerInputRef.current?.focus(); }} onCheck={() => client.reconcile()}
      onSaved={async () => {
        const lease = objectiveDraftLease.current;
        if (!lease || client.taskObjectiveApi()?.ownerKey !== lease.ownerKey) return;
        const snapshot = await mobileComposerDrafts.readSnapshot(lease.identity);
        if (!snapshot.draft || !mobileComposerDraftsEqual(snapshot.draft, lease.draft) || client.taskObjectiveApi()?.ownerKey !== lease.ownerKey) return;
        if (!await mobileComposerDrafts.clearIfRevision(lease.identity, snapshot.revision)) return;
        await mobileComposerDrafts.flush(lease.identity);
        if (taskMountedRef.current && draftIdentityRef.current
          && mobileComposerDraftIdentityKey(draftIdentityRef.current) === mobileComposerDraftIdentityKey(lease.identity)) {
          const next = emptyMobileComposerDraft(); composerDraftRef.current = next; setDraft(next);
          composerSelectionRef.current = { start: 0, end: 0 }; setComposerSelection({ start: 0, end: 0 });
        }
        for (const attachment of lease.draft.attachments) await mobileAttachmentFiles.remove(lease.identity.profileId, attachment).catch(() => undefined);
        objectiveDraftLease.current = undefined;
      }} />
    <MobileNativeTreeSheet visible={nativeTreeVisible && nativeTreeControls !== undefined} locale={locale}
      controls={nativeTreeControls} busy={state.busy || nativeTreePending} colors={colors}
      onClose={() => setNativeTreeVisible(false)}
      onLoad={(authorityKey) => client.loadTaskNativeTree(authorityKey)}
      onNavigate={(authorityKey, tree, entryId, summarize, customInstructions) => client.navigateTaskNativeTree(
        authorityKey,
        tree,
        entryId,
        summarize,
        customInstructions
      )}
      onError={setLocalError} />
    <MobileSessionMentionSheet visible={sessionMentionsVisible && sessionMentionControls !== undefined} locale={locale}
      controls={sessionMentionControls} busy={state.busy} error={sessionMentionError} colors={colors}
      onClose={() => { setSessionMentionsVisible(false); setSessionMentionError(""); }} onSelect={insertSessionMention} />
    <MobileWorkspaceMentionSheet visible={workspaceMentionsVisible && (queueEdit ? queueDirectoryControls : workspaceMentionControls) !== undefined} locale={locale}
      controls={queueEdit ? queueDirectoryControls : workspaceMentionControls} busy={state.busy} colors={colors}
      onClose={() => setWorkspaceMentionsVisible(false)}
      onLoadDirectory={(surfaceOwnerKey, parentPath, signal) => client.listTaskWorkspaceMentionDirectory(surfaceOwnerKey, parentPath, signal)}
      onLoadFileIndex={(surfaceOwnerKey, signal) => client.listTaskWorkspaceMentionFileIndex(surfaceOwnerKey, signal)}
      onSelect={insertWorkspaceMention} />
    <MobileCatalogMentionSheet visible={catalogMentionsVisible && catalogMentionControls !== undefined} locale={locale}
      controls={catalogMentionControls} busy={state.busy} colors={colors}
      onClose={() => setCatalogMentionsVisible(false)}
      onLoad={(surfaceOwnerKey, signal) => client.listTaskCatalogMentionCatalog(surfaceOwnerKey, signal)}
      onSelect={insertCatalogMention} />
    <MobileTaskTagsSheet visible={taskTagsVisible && state.status === "connected"} session={session}
      catalog={state.owner?.taskTagCatalog} client={client} colors={colors} locale={locale}
      onClose={() => setTaskTagsVisible(false)} />
    {taskShortcuts.preview && <MobileTaskShortcutPreview key={taskShortcuts.preview.access.clickId}
      preview={taskShortcuts.preview} colors={colors} locale={locale} onClose={taskShortcuts.close} onMinimize={taskShortcuts.minimize}
      onError={setLocalError} />}
    {openedLiveScreen && <MobileExtensionLiveScreen key={JSON.stringify([openedLiveScreen.source.ownerKey, mobileLiveScreenKey(openedLiveScreen.screen)])}
      source={openedLiveScreen.source} screen={openedLiveScreen.screen} colors={colors} locale={locale}
      {...(state.saved.some(profile => profile.profileId === state.activeProfileId) ? { preferences: mobilePlainStorage } : {})}
      onPresentationChange={presenting => setSelectedLiveScreen(previous => previous?.source === openedLiveScreen.source
        && previous.screen === openedLiveScreen.screen && previous.presenting !== presenting ? { ...previous, presenting } : previous)}
      onClose={() => setSelectedLiveScreen(undefined)} />}
    </View>
    <MobileDrawer visible={drawerOpen} width={drawerWidthRef.current} backgroundColor={colors.surface}
      borderColor={colors.border} locale={locale}
      onClose={() => taskHomeNavigator.close()} onMountedChange={setDrawerMounted}
      initialFocusRef={homeNavigation?.menuButtonRef ?? fallbackHomeMenuRef}
      onClosed={() => {
        taskHomeNavigator.closed();
        if (homeLayout.mode === "drawer") focusNative(drawerMenuRef);
      }} testID="task.drawer">
      {renderTaskHome("drawer")}
    </MobileDrawer>
  </View>;
}

const filesClipboardMessages = { copied: "files.presentation.copied", failed: "files.presentation.copyFailed", unknown: "files.presentation.copyUnknown", busy: "files.presentation.copyBusy" } as const;

export function FilesScreen({ colors, state, locale, onBack, onAdded, initialSource }: ScreenProps & {
  onBack: () => void; onAdded: () => void; initialSource?: MobileFilesComposerSource;
}) {
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<MobileFilesSearchMode>("name");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [localError, setLocalError] = useState("");
  const [imageOutputNotice, setImageOutputNotice] = useState("");
  const [handoffBusy, setHandoffBusy] = useState(false);
  const [fileShareBusy, setFileShareBusy] = useState(false);
  const [fileShareProgress, setFileShareProgress] = useState<MobileFileShareProgress>();
  const [previewShareError, setPreviewShareError] = useState<{ readonly owner: string; readonly message: string }>();
  const [galleryOpening, setGalleryOpening] = useState(false);
  const [clipboardBusy, setClipboardBusy] = useState(false);
  const [clipboardNotice, setClipboardNotice] = useState<Exclude<MobileFilesClipboardResult, "retired">>();
  const clipboardFlight = useRef<symbol | undefined>(undefined);
  const [previewSource, setPreviewSource] = useState<MobileFilesComposerSource | undefined>(initialSource);
  const handoffRef = useRef<AbortController | undefined>(undefined);
  const fileShareRef = useRef<AbortController | undefined>(undefined);
  const filesMountedRef = useRef(true);
  const authorityKey = client.filesAuthorityKey();
  const connected = state.status === "connected" && authorityKey !== undefined;
  const files = state.files;
  const canAddDirectory = client.taskWorkspaceMentionControls()?.policy.directories === true;
  const currentDirectoryInput: MobileFilesComposerInput | undefined = canAddDirectory && authorityKey && files.directoryRevision
    && files.location.kind === "workspace" && files.location.path !== ""
    ? { kind: "current-directory", location: files.location, authorityKey, revision: files.directoryRevision }
    : undefined;
  const currentPreviewSource = files.previewPager?.pages[files.previewPager.index]?.source ?? previewSource;
  const currentPreviewPage = files.previewPager?.pages[files.previewPager.index];
  // Name-only search results have no size until the original is resolved.
  const pdfOverShareLimit = files.preview?.kind === "unsupported" && typeof files.preview.reason !== "string"
    && files.preview.reason.kind === "pdf-too-large" && !shareableBlobSize(files.preview.byteSize);
  const previewShareOwner = files.preview && JSON.stringify([
    authorityKey, files.previewPager?.id, currentPreviewPage?.key, files.preview.sourceLabel, files.preview.revisionKey
  ]);
  const failedTextPreview = files.preview?.kind === "error" && currentPreviewPage?.kind === "workspace"
    && isTextFilePreviewMetadata(currentPreviewPage.mediaType, currentPreviewPage.title) ? files.preview : undefined;
  const initialPagerSource = useRef<MobileFilesComposerSource | undefined>(undefined);
  const searching = query.trim().length > 0;
  const currentSearch = searching && files.searchQuery === query.trim() && files.searchMode === mode && files.searchCaseSensitive === caseSensitive;
  const imageGallery = useMobileImageGallery(locale, () => {
    client.closeFiles();
    onAdded();
  });
  const filesBusy = handoffBusy || fileShareBusy || galleryOpening || clipboardBusy || imageGallery.view !== undefined;
  useEffect(() => {
    filesClipboard.cancel(); clipboardFlight.current = undefined; setClipboardBusy(false); setClipboardNotice(undefined);
    return () => { filesClipboard.cancel(); clipboardFlight.current = undefined; };
  }, [authorityKey, files.open, files.directoryRevision, files.artifactsRevision, files.location, files.preview, files.status]);
  const copyFilesValue = (
    prepare: () => MobileFilesClipboardLease,
    cancellation?: AbortSignal,
    allowGallery = false
  ): Promise<MobileFilesClipboardResult> => {
    if (client.state.files !== files || client.filesAuthorityKey() !== authorityKey) return Promise.resolve("retired");
    if (clipboardFlight.current || handoffRef.current || fileShareRef.current || galleryOpening
      || !allowGallery && imageGallery.view !== undefined) return Promise.resolve("busy");
    const flight = Symbol(); clipboardFlight.current = flight;
    setClipboardBusy(true); setClipboardNotice(undefined);
    let lease: MobileFilesClipboardLease;
    try { lease = prepare(); }
    catch { clipboardFlight.current = undefined; setClipboardBusy(false); setClipboardNotice("failed"); return Promise.resolve("failed"); }
    return filesClipboard.copy(lease, cancellation).then((result) => {
      if (!filesMountedRef.current || clipboardFlight.current !== flight || result === "retired") return result;
      try { lease.assertCurrent(); setClipboardNotice(result); } catch { /* The completed write belongs to the retired source. */ }
      return result;
    }).finally(() => {
      if (clipboardFlight.current === flight) { clipboardFlight.current = undefined; if (filesMountedRef.current) setClipboardBusy(false); }
    });
  };
  const copyPath = (source?: MobileFilesComposerSource): void => {
    void copyFilesValue(() => client.prepareFilesPathCopy(files, source));
  };
  const preferenceRevision = useSyncExternalStore(useCallback((listener) => mobileFilesPreferences.subscribe(listener), []), () => mobileFilesPreferences.revision);
  const preferenceScope = useMemo(() => state.activeProfileId && state.owner?.server?.serverId && files.workspace?.workspaceId
    ? { profileId: state.activeProfileId, serverId: state.owner.server.serverId, workspaceId: files.workspace.workspaceId } : undefined,
  [state.activeProfileId, state.owner?.server?.serverId, files.workspace?.workspaceId]);
  const filesPreferences = useMemo(() => mobileFilesPreferences.get(preferenceScope), [preferenceRevision, preferenceScope]);
  useEffect(() => {
    if (!connected || !files.open || files.authorityKey !== authorityKey || files.status !== "ready"
      || !initialSource || initialPagerSource.current === initialSource || files.previewPager || files.preview?.kind === "loading") return;
    initialPagerSource.current = initialSource;
    void client.openFilesPreviewPager(initialSource, filesPreferences.sort).catch((error) => setLocalError(errorText(error)));
  }, [authorityKey, connected, files.authorityKey, files.open, files.preview, files.previewPager, files.status, filesPreferences.sort, initialSource]);
  const preferenceScopeKey = preferenceScope ? JSON.stringify(preferenceScope) : "";
  const preferenceScopeRef = useRef(preferenceScopeKey); preferenceScopeRef.current = preferenceScopeKey;
  const [preferenceFailed, setPreferenceFailed] = useState(false);
  useEffect(() => {
    let current = true; setPreferenceFailed(false);
    void mobileFilesPreferences.hydrate().catch(() => { if (current) setPreferenceFailed(true); });
    return () => { current = false; };
  }, [preferenceScopeKey]);
  const setFilesPreferences = (preferences: MobileFilesPreferences): void => {
    if (!preferenceScope || filesBusy) return;
    setPreferenceFailed(false); const key = preferenceScopeKey;
    void mobileFilesPreferences.set(preferenceScope, preferences).catch(() => {
      if (filesMountedRef.current && preferenceScopeRef.current === key) setPreferenceFailed(true);
    });
  };

  useEffect(() => {
    if (!connected || !authorityKey) return;
    if (!files.open || files.authorityKey !== authorityKey || files.status === "offline" || files.status === "idle") {
      setLocalError("");
      void client.openFiles().catch((error) => setLocalError(errorText(error)));
    }
  }, [authorityKey, connected, files.authorityKey, files.open, files.status]);

  useEffect(() => {
    filesMountedRef.current = true;
    return () => {
      filesMountedRef.current = false;
      filesClipboard.cancel(); clipboardFlight.current = undefined;
      handoffRef.current?.abort();
      handoffRef.current = undefined;
      fileShareRef.current?.abort();
      fileShareRef.current = undefined;
      client.closeFiles();
    };
  }, []);

  useEffect(() => {
    if (!files.open || filesBusy) return;
    const timer = setTimeout(() => {
      void client.searchFiles(query, mode, caseSensitive).catch((error) => setLocalError(errorText(error)));
    }, 250);
    return () => clearTimeout(timer);
  }, [caseSensitive, files.artifactsRevision, files.authorityKey, files.fileIndexRevision, files.open, filesBusy, mode, query]);

  const run = (action: () => Promise<void>): void => {
    if (handoffRef.current || filesBusy) return;
    setLocalError("");
    void action().catch((error) => setLocalError(errorText(error)));
  };
  const leave = (): void => {
    filesClipboard.cancel(); clipboardFlight.current = undefined;
    handoffRef.current?.abort();
    handoffRef.current = undefined;
    fileShareRef.current?.abort();
    fileShareRef.current = undefined;
    imageGallery.close();
    client.closeFiles();
    onBack();
  };
  const openPreview = (source: MobileFilesComposerSource): void => {
    if (handoffRef.current || filesBusy) return;
    setPreviewSource(source);
    run(() => client.openFilesPreviewPager(source, filesPreferences.sort));
  };
  const openResult = (result: MobileFileSearchResult): void => openPreview(
    { kind: "search-result", result }
  );
  const openGallery = (source: MobileFilesComposerSource): void => {
    if (handoffRef.current || galleryOpening || imageGallery.view) return;
    setGalleryOpening(true);
    setLocalError("");
    client.closeFilesPreview();
    setPreviewSource(undefined);
    void imageGallery.open((signal) => client.openFilesImageGallery(source, signal, filesPreferences.sort))
      .catch((error) => setLocalError(errorText(error)))
      .finally(() => setGalleryOpening(false));
  };
  const addToComposer = (source: MobileFilesComposerInput): void => {
    if (handoffRef.current || galleryOpening || imageGallery.view) return;
    const controller = new AbortController();
    handoffRef.current = controller;
    setHandoffBusy(true);
    setLocalError("");
    void client.addFilesItemToComposer(source, controller.signal).then(() => {
      if (handoffRef.current !== controller) return;
      handoffRef.current = undefined;
      setHandoffBusy(false);
      setPreviewSource(undefined);
      client.closeFiles();
      onAdded();
    }).catch((error) => {
      if (handoffRef.current !== controller) return;
      handoffRef.current = undefined;
      setHandoffBusy(false);
      setPreviewSource(undefined);
      client.closeFilesPreview();
      setLocalError(errorText(error));
    });
  };
  const shareFile = (source: MobileFilesComposerSource, previewOwner?: string): void => {
    if (handoffRef.current || fileShareRef.current || galleryOpening || imageGallery.view) return;
    const controller = new AbortController();
    fileShareRef.current = controller;
    setFileShareBusy(true);
    setFileShareProgress(undefined);
    setImageOutputNotice("");
    setLocalError("");
    setPreviewShareError(undefined);
    void client.shareFilesItem(source, (progress) => {
      if (filesMountedRef.current && fileShareRef.current === controller) setFileShareProgress(progress);
    }, controller.signal).catch((error) => {
      if (!controller.signal.aborted && filesMountedRef.current && fileShareRef.current === controller) {
        const message = errorText(error);
        if (previewOwner === undefined) setLocalError(message);
        else setPreviewShareError({ owner: previewOwner, message });
      }
    }).finally(() => {
      if (fileShareRef.current !== controller) return;
      fileShareRef.current = undefined;
      if (filesMountedRef.current) {
        setFileShareBusy(false);
        setFileShareProgress(undefined);
      }
    });
  };
  const locationTitle = files.location.kind === "generated"
    ? mobileMessage(locale, "files.generated")
    : files.location.path || files.workspace?.displayName || mobileMessage(locale, "files.workspace");

  const previewModalOpen = files.preview !== undefined || imageGallery.view !== undefined;
  return <View style={styles.fill}>
    <View style={styles.fill} accessibilityElementsHidden={previewModalOpen}
      importantForAccessibility={previewModalOpen ? "no-hide-descendants" : "auto"}>
    <View style={[styles.header, { borderBottomColor: colors.border }]}>
      <Back onPress={leave} colors={colors} label={mobileMessage(locale, "files.task")}
        accessibilityLabel={mobileMessage(locale, "common.backTo", { label: mobileMessage(locale, "files.task") })} />
      <View style={styles.fill}>
        <Text style={[styles.title, { color: colors.ink }]} numberOfLines={1}>{mobileMessage(locale, "files.title")}</Text>
        <Text style={[styles.caption, { color: colors.muted }]} numberOfLines={1}>{locationTitle}</Text>
      </View>
      <Action label={mobileMessage(locale, files.status === "loading" ? "common.refreshing" : "common.refresh")} compact colors={colors}
        disabled={!connected || files.status === "loading" || filesBusy} onPress={() => run(() => client.refreshFiles())} />
    </View>

    {files.status === "offline" && <View style={[styles.connectionNotice, { backgroundColor: colors.surface, borderColor: colors.border }]}>
      <View style={[styles.statusDot, { backgroundColor: colors.negative }]} />
      <Text style={[styles.caption, styles.fill, { color: colors.muted }]}>{mobileMessage(locale, "files.offline")}</Text>
    </View>}
    {(localError || files.error) && <Banner text={localError || files.error || ""} colors={colors} />}
    {preferenceFailed && <Banner text={mobileMessage(locale, "files.presentation.preferenceError")} colors={colors} />}
    {clipboardNotice && <Notice text={mobileMessage(locale, filesClipboardMessages[clipboardNotice])} colors={colors} locale={locale} onDismiss={() => setClipboardNotice(undefined)} />}
    {clipboardBusy && <View accessibilityLiveRegion="polite" style={styles.connectionNotice}>
      <ActivityIndicator color={colors.accent} /><Text style={[styles.caption, { color: colors.muted }]}>{mobileMessage(locale, "files.presentation.copying")}</Text>
    </View>}
    {imageOutputNotice && <Notice text={imageOutputNotice} colors={colors} locale={locale}
      onDismiss={() => setImageOutputNotice("")} />}
    {handoffBusy && <View accessibilityLiveRegion="polite" style={[styles.connectionNotice, { backgroundColor: colors.surface, borderColor: colors.border }]}>
      <ActivityIndicator color={colors.accent} />
      <Text style={[styles.caption, styles.fill, { color: colors.muted }]}>{mobileMessage(locale, "preview.addingVerified")}</Text>
    </View>}
    {fileShareBusy && <View accessibilityLiveRegion="polite" style={[styles.connectionNotice, { backgroundColor: colors.surface, borderColor: colors.border }]}>
      <ActivityIndicator color={colors.accent} />
      <Text style={[styles.caption, styles.fill, { color: colors.muted }]}>{formatMobileFileShareProgress(fileShareProgress, locale)}</Text>
    </View>}
    {galleryOpening && <View accessibilityLiveRegion="polite" style={[styles.connectionNotice, { backgroundColor: colors.surface, borderColor: colors.border }]}>
      <ActivityIndicator color={colors.accent} />
      <Text style={[styles.caption, styles.fill, { color: colors.muted }]}>{mobileMessage(locale, "files.verifyingGallery")}</Text>
    </View>}
    {files.watchError
      && <Banner text={mobileMessage(locale, "files.watchUnavailable", { error: files.watchError })} colors={colors} />}

    <MobileFilesToolbar colors={colors} locale={locale} location={files.location.kind}
      generatedCount={files.artifacts.length} navigationDisabled={!connected || filesBusy}
      searchDisabled={filesBusy} searching={files.searchStatus === "searching"}
      query={query} mode={mode} caseSensitive={caseSensitive}
      onOpenWorkspace={() => run(() => client.openFilesDirectory(""))}
      onOpenGenerated={() => {
        setLocalError("");
        try { client.openGeneratedFiles(); } catch (error) { setLocalError(errorText(error)); }
      }}
      onQueryChange={setQuery} onModeChange={setMode}
      onToggleCaseSensitive={() => setCaseSensitive((value) => !value)} />
    {currentSearch && files.searchError && <Banner text={files.searchError} colors={colors} />}
    {currentSearch && files.searchTruncated && <Text accessibilityRole="alert" style={[styles.warning, { color: colors.negative }]}>
      {mode === "name" ? mobileMessage(locale, "files.partialIndex", { count: files.fileIndex.length })
        : mobileMessage(locale, "files.resultsTruncated")}
    </Text>}

    {files.status === "loading" && files.entries.length === 0 && files.artifacts.length === 0
      ? <Centered label={mobileMessage(locale, "files.loading")} colors={colors} />
      : searching ? <ScrollView style={styles.fill} contentContainerStyle={styles.filesList} keyboardShouldPersistTaps="handled">
          <Text style={[styles.section, { color: colors.muted }]}>{mobileMessage(locale,
            mode === "name" ? "files.nameScope" : "files.contentScope", { workspace: files.workspace?.displayName || mobileMessage(locale, "files.workspaceRoot") })}</Text>
          {currentSearch && files.searchStatus === "ready" && files.searchResults.length === 0
            && <Text style={[styles.description, { color: colors.muted }]}>{mode === "name" && files.searchTruncated
              ? mobileMessage(locale, "files.noMatchesPartialIndex", { count: files.fileIndex.length })
              : mobileMessage(locale, "files.noMatches")}</Text>}
          {currentSearch && files.searchResults.map((result, index) => <FileSearchResultRow key={fileSearchResultKey(result, index)}
            result={result} colors={colors} locale={locale} disabled={!connected || filesBusy} onPress={() => openResult(result)}
            shareDisabled={!shareableFileSearchResult(result)}
            onShare={() => shareFile({ kind: "search-result", result })}
            onAdd={() => addToComposer({ kind: "search-result", result })} />)}
          {currentSearch && files.searchStatus === "ready" && !(mode === "name" && files.searchTruncated && files.searchResults.length === 0) && <Text style={[styles.caption, { color: colors.muted }]}>
            {mode === "content"
              ? mobileMessage(locale, files.searchTotalFiles === 1 ? "files.resultAcrossOne" : "files.resultAcrossMany", {
                results: files.searchResults.length,
                files: files.searchTotalFiles
              })
              : files.searchResults.length < files.searchTotalFiles
              ? mobileMessage(locale, "files.shownMatches", { shown: files.searchResults.length, total: files.searchTotalFiles })
              : mobileMessage(locale, files.searchResults.length === 1 ? "files.resultOne" : "files.resultMany", {
                count: files.searchResults.length
              })}
          </Text>}
      </ScrollView> : <MobileFilesBrowser files={files} preferences={filesPreferences} colors={colors} locale={locale}
        thumbnailClient={client}
        onCopy={copyPath} onCopyDirectory={() => copyPath()}
        disabled={!connected || filesBusy} preferencesDisabled={!preferenceScope || filesBusy} onPreferences={setFilesPreferences}
        onDirectory={(path) => run(() => client.openFilesDirectory(path))} onAdd={addToComposer} onShare={shareFile}
        canAddDirectory={canAddDirectory}
        onAddCurrentDirectory={currentDirectoryInput === undefined ? undefined : () => addToComposer(currentDirectoryInput)}
        canShare={(source) => source.kind === "artifact" ? shareableBlobSize(source.artifact.blob?.byteSize)
          : source.kind === "workspace-entry" && source.entry.kind === FileKind.REGULAR && shareableBlobSize(source.entry.revision?.byteSize)}
        onOpen={(source) => {
          if (source.kind === "artifact") {
            if (mobileImageGalleryMediaType(source.artifact.blob?.mediaType ?? "")
              && !isDrawioFilePath(source.artifact.blob?.fileName || source.artifact.title)) openGallery(source);
            else openPreview(source);
          } else if (source.kind === "workspace-entry") {
            if (source.entry.kind === FileKind.DIRECTORY) run(() => client.previewWorkspaceEntry(source.entry));
            else if (source.entry.kind === FileKind.REGULAR && mobileImageGalleryMediaType(source.entry.mediaType)
              && !isDrawioFilePath(source.entry.relativePath)) openGallery(source);
            else openPreview(source);
          } else openResult(source.result);
        }} />}
    </View>
    <FilePreviewModal colors={colors} preview={files.preview} source={currentPreviewSource} pager={files.previewPager} workspaceHtmlNavigation
      onRetry={failedTextPreview ? () => run(() => client.retryFilesTextPreview(failedTextPreview)) : undefined}
      onQuoted={() => { setPreviewSource(undefined); client.closeFiles(); onAdded(); }}
      onNavigate={(id, key) => run(() => client.selectFilesPreviewPage(id, key))} busy={handoffBusy} locale={locale}
      sharing={fileShareBusy} shareProgress={fileShareProgress}
      shareError={previewShareError && previewShareError.owner === previewShareOwner ? previewShareError.message : undefined}
      copying={clipboardBusy}
      copyLabel={currentPreviewPage ? mobileMessage(locale, currentPreviewPage.kind === "workspace"
        ? "files.presentation.copyPath" : "files.presentation.copyName") : undefined}
      copyStatus={clipboardBusy ? mobileMessage(locale, "files.presentation.copying")
        : clipboardNotice ? mobileMessage(locale, filesClipboardMessages[clipboardNotice]) : undefined}
      onCopy={files.previewPager && currentPreviewPage && files.preview?.kind !== "loading"
        ? () => { void copyFilesValue(() => client.prepareFilesPreviewPathCopy(files, files.previewPager!.id, currentPreviewPage.key)); }
        : undefined}
      onShare={currentPreviewSource && shareableMobileFilesSource(currentPreviewSource) && !pdfOverShareLimit
        ? () => shareFile(currentPreviewSource, previewShareOwner) : undefined}
      onAdd={addToComposer} onOpenImage={openGallery} onClose={() => {
        setPreviewSource(undefined);
        setPreviewShareError(undefined);
        client.closeFilesPreview();
      }} />
    {imageGallery.view && <MobileImageLightbox key={imageGallery.view.descriptor.leaseId}
      session={imageGallery.view.session}
      locale={locale}
      gallery={{
        descriptor: imageGallery.view.descriptor, pageIndex: imageGallery.view.pageIndex, pageKey: imageGallery.view.pageKey,
        ...(imageGallery.view.preview ? { preview: imageGallery.view.preview } : {}),
        ...(imageGallery.view.adjacentPreviews ? { adjacentPreviews: imageGallery.view.adjacentPreviews } : {}),
        busy: imageGallery.view.busy,
        ...(imageGallery.view.failed ? { error: mobileMessage(locale, "image.previewFailed") } : {}),
        onRetry: imageGallery.retry, onNativeFailed: imageGallery.nativeFailed, onPreviewFailed: imageGallery.previewFailed,
        onNavigate: imageGallery.navigate,
        ...(imageGallery.view.session || (imageGallery.view.failed && imageGallery.view.descriptor.sourceKind === "workspace") ? {
          copySourceLabel: mobileMessage(locale, imageGallery.view.descriptor.sourceKind === "workspace"
            ? "files.presentation.copyPath" : "files.presentation.copyName"),
          onCopySource: async (signal: AbortSignal): Promise<string> => {
            const view = imageGallery.view;
            if (!view || view.busy) throw new Error(mobileMessage(locale, "task.error.galleryClosed"));
            const page = view.descriptor.pages[view.pageIndex];
            if (!page) throw new Error(mobileMessage(locale, "task.error.galleryClosed"));
            const selection = view.session && !view.failed ? { kind: "loaded" as const, loadId: view.session.leaseId }
              : { kind: "failed" as const, pageIndex: view.pageIndex, isCurrent: () => imageGallery.isCurrentFailedPage(view.pageKey) };
            const result = await copyFilesValue(() => client.prepareFilesImageGalleryPathCopy(
              view.descriptor.leaseId, page.pageId, selection
            ), signal, true);
            signal.throwIfAborted();
            if (result !== "copied") throw new Error(mobileMessage(locale,
              result === "retired" ? "files.presentation.copyFailed" : filesClipboardMessages[result]));
            return mobileMessage(locale, "files.presentation.copied");
          }
        } : {}),
        onAddOriginal: imageGallery.addOriginal,
        onShareOriginal: imageGallery.shareOriginal,
        onDecoded: imageGallery.decoded
      }}
      onOutputAction={async (action, decoded, rendered, signal) => {
        setImageOutputNotice("");
        setLocalError("");
        try {
          const view = imageGallery.view;
          if (!view?.session || view.busy || view.failed) throw new Error(mobileMessage(locale, "task.error.galleryClosed"));
          const message = await performMobileImageOutput(view.session, action, decoded, rendered, signal, locale);
          if (!signal.aborted) setImageOutputNotice(message);
          return message;
        } catch (failure) {
          if (!signal.aborted) setLocalError(errorText(failure));
          throw failure;
        }
      }}
      onClose={imageGallery.close} onSave={imageGallery.save} />}
  </View>;
}

function MobileRuntimeHandoff({ eventId, locale, colors, client, metrics, interactive, onInspect }: {
  eventId: string; locale: string; colors: Colors; client: MobileClient; interactive: boolean;
  onInspect(): void;
  metrics?: import("@joko/contracts").RuntimeHandoffMetrics;
}) {
  const owner = interactive ? client.runtimeHandoffReadOwner() : undefined;
  const [detail, setDetail] = useState<{ owner: string; eventId: string; loading: boolean; value?: RuntimeHandoffInspection }>();
  const request = useRef<AbortController | undefined>(undefined);
  const current = owner !== undefined && detail?.owner === owner && detail.eventId === eventId ? detail : undefined;
  useEffect(() => () => request.current?.abort(), [owner, eventId]);
  const copy = sessionHandoffDetails(locale);
  const summary = current?.value?.metrics ?? metrics;
  const toggle = () => {
    if (!owner || client.runtimeHandoffReadOwner() !== owner) return;
    request.current?.abort();
    if (current) { setDetail(undefined); return; }
    onInspect();
    const load = new AbortController();
    request.current = load;
    setDetail({ owner, eventId, loading: true });
    void client.readRuntimeHandoff(owner, eventId, load.signal).then(value => {
      if (!load.signal.aborted) setDetail({ owner, eventId, loading: false, value });
    }, () => {
      if (!load.signal.aborted) setDetail({ owner, eventId, loading: false });
    });
  };
  return <View>
    {summary && <Text style={[styles.caption, { color: colors.muted }]}>{sessionHandoffMetricsLabel(locale, summary)}</Text>}
    {owner && <Pressable testID="task.runtimeHandoff.toggle" style={styles.inlineTouchAction} accessibilityRole="button"
      accessibilityLabel={current ? copy.hide : copy.show}
      accessibilityState={{ expanded: current !== undefined }} onPress={toggle}>
      <Text style={[styles.label, { color: colors.accent }]}>{current ? copy.hide : copy.show}</Text>
    </Pressable>}
    {current?.loading && <Text accessibilityLiveRegion="polite" style={[styles.caption, { color: colors.muted }]}>{copy.loading}</Text>}
    {current && !current.loading && (current.value ? <>
      <Text style={[styles.caption, { color: colors.muted }]}>{current.value.consumed ? copy.consumed : copy.pending}</Text>
      <Text selectable style={[styles.label, { color: colors.ink }]}>{current.value.preview}</Text>
    </> : <Text accessibilityLiveRegion="polite" style={[styles.caption, { color: colors.muted }]}>{copy.unavailable}</Text>)}
  </View>;
}

function FileSearchResultRow({ result, colors, locale, disabled, shareDisabled, onPress, onAdd, onShare }: {
  result: MobileFileSearchResult; colors: Colors; locale: MobileSupportedLocale; disabled: boolean; shareDisabled: boolean;
  onPress: () => void; onAdd: () => void; onShare: () => void;
}) {
  const path = result.kind === "artifact" ? artifactTitle(result.artifact)
    : result.kind === "workspace-content" ? result.match.relativePath : result.relativePath;
  const detail = result.kind === "artifact"
    ? `${mobileMessage(locale, "files.generated")} · ${result.artifact.blob?.mediaType || "application/octet-stream"}`
    : result.kind === "workspace-content"
      ? result.match.linePreview || mobileMessage(locale, "files.contentMatch")
      : mobileMessage(locale, "files.workspaceFile");
  return <View style={styles.fileActionRow}>
    <Pressable accessibilityRole="button" accessibilityLabel={mobileMessage(locale, "files.previewResult", { name: path })}
      disabled={disabled} onPress={onPress}
      style={[styles.fileRow, styles.fileRowMain, { backgroundColor: colors.surface, borderColor: colors.border }, disabled && styles.disabled]}>
      <Text style={styles.fileGlyph}>{result.kind === "artifact" ? "◆" : "◇"}</Text>
      <View style={styles.fill}><Text style={[styles.label, { color: colors.ink }]} numberOfLines={1}>{path}</Text>
        <Text style={[styles.caption, { color: colors.muted }]} numberOfLines={2}>{detail}</Text></View>
      <Text style={[styles.chevron, { color: colors.muted }]}>›</Text>
    </Pressable>
    <Action label={mobileMessage(locale, "common.add")}
      accessibilityLabel={mobileMessage(locale, "files.addResult", { name: path })} compact colors={colors}
      disabled={disabled} onPress={onAdd} />
    <Action label={mobileMessage(locale, "common.share")}
      accessibilityLabel={mobileMessage(locale, "files.shareResult", { name: path })} compact colors={colors}
      disabled={disabled || shareDisabled} onPress={onShare} />
  </View>;
}

function FilePreviewIdentity({ colors, locale, title, sourceLabel }: {
  colors: Colors; locale: MobileSupportedLocale; title: string; sourceLabel: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const text = <>
    <Text selectable={expanded} numberOfLines={expanded ? undefined : 1} ellipsizeMode="middle"
      style={[styles.previewTitle, { color: colors.ink }]}>{title}</Text>
    {sourceLabel !== title && <Text selectable={expanded} numberOfLines={expanded ? undefined : 1} ellipsizeMode="middle"
      style={[styles.caption, { color: colors.muted }]}>{sourceLabel}</Text>}
  </>;
  return <>
    <View style={styles.fill}>
      {expanded ? <ScrollView style={styles.previewDetails} nestedScrollEnabled>{text}</ScrollView> : text}
    </View>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded }}
      accessibilityLabel={mobileMessage(locale, expanded ? "preview.hideDetails" : "preview.showDetails")}
      onPress={() => setExpanded(current => !current)} style={styles.previewDisclosure}>
      <Text style={[styles.caption, { color: colors.ink }]}>{mobileMessage(locale, "preview.details")} {expanded ? "⌃" : "⌄"}</Text>
    </Pressable>
  </>;
}

function FilePreviewModal({ colors, preview, source, pager, onNavigate, busy, sharing = false, shareProgress, shareError, backLabel,
  backAccessibilityLabel, loadingLabel, locale, copying = false, copyLabel, copyStatus, onCopy,
  onAdd, onOpenImage, onShare, onClose, onQuoted, onRetry, workspaceHtmlNavigation }: {
  colors: Colors;
  preview: MobileFilePreview | undefined;
  source?: MobileFilesComposerSource;
  pager?: FilesPreviewPager;
  workspaceHtmlNavigation?: boolean;
  onNavigate?: (pagerId: string, pageKey: string) => void;
  busy: boolean;
  sharing?: boolean;
  copying?: boolean;
  shareProgress?: MobileFileShareProgress;
  shareError?: string;
  copyLabel?: string;
  copyStatus?: string;
  onCopy?: () => void;
  backLabel?: string;
  backAccessibilityLabel?: string;
  loadingLabel?: string;
  locale: MobileSupportedLocale;
  onAdd?: (source: MobileFilesComposerSource) => void;
  onOpenImage?: (source: MobileFilesComposerSource) => void;
  onShare?: () => void;
  onRetry?: () => void;
  onClose: () => void;
  onQuoted?: () => void;
}) {
  const textActions = useMobileFileTextActions({ client, preview, clipboard: filesClipboard, disabled: busy || sharing, onQuoted, locale });
  const audioArtwork = useMobileAudioArtwork(client, preview);
  const [mediaStatus, setMediaStatus] = useState<MobileMediaPlayerStatus>();
  const [pdfStatus, setPdfStatus] = useState<MobilePdfViewerStatus>();
  const [modelStatus, setModelStatus] = useState<MobileModelViewerStatus>();
  const [textView, setTextView] = useState<{ identity: string; view: MobileFileTextView }>();
  const closeRequestedForRef = useRef<string | undefined>(undefined);
  const exactBackLabel = backLabel ?? mobileMessage(locale, "preview.filesTitle");
  const exactLoadingLabel = loadingLabel ?? mobileMessage(locale, "preview.loadingExact");
  const mediaLeaseId = preview?.kind === "media" ? preview.leaseId : undefined;
  const pdfLeaseId = preview?.kind === "pdf" ? preview.leaseId : undefined;
  const modelLeaseId = preview?.kind === "model" ? preview.leaseId : undefined;
  useEffect(() => setMediaStatus(undefined), [mediaLeaseId]);
  useEffect(() => setPdfStatus(undefined), [pdfLeaseId]);
  useEffect(() => setModelStatus(undefined), [modelLeaseId]);
  const blocked = busy || sharing || copying || textActions.busy;
  const previewIdentity = preview ? JSON.stringify([preview.kind, preview.sourceLabel, preview.revisionKey]) : undefined;
  const currentPreviewIdentity = useRef(previewIdentity); currentPreviewIdentity.current = previewIdentity;
  const website = textView?.identity === previewIdentity && textView?.view === "website";
  const onTextViewChange = useCallback((view: MobileFileTextView) => {
    if (previewIdentity && currentPreviewIdentity.current === previewIdentity) setTextView({ identity: previewIdentity, view });
  }, [previewIdentity]);
  useEffect(() => {
    if (previewIdentity === undefined) closeRequestedForRef.current = undefined;
  }, [previewIdentity]);
  const requestClose = useCallback(() => {
    if (blocked || previewIdentity === undefined || closeRequestedForRef.current === previewIdentity) return;
    closeRequestedForRef.current = previewIdentity;
    onClose();
  }, [blocked, onClose, previewIdentity]);
  const mediaPlayer = preview?.kind === "media" ? <MobileMediaPlayer
    key={preview.leaseId} background={colors.background} border={colors.border} ink={colors.ink}
    instanceId={preview.leaseId} kind={preview.mediaKind} locale={locale} mediaType={preview.mediaType}
    onStatusChange={setMediaStatus} style={styles.mediaPreview} surface={colors.surface}
    title={preview.title} uri={preview.uri} /> : undefined;
  const contents = <SafeAreaView accessibilityViewIsModal style={[styles.fill, { backgroundColor: colors.background }]}
      edges={["top", "bottom", "left", "right"]}>
      {preview && <>
        <View style={styles.previewHeader}>
          <View style={styles.previewIdentity}>
            <Back onPress={requestClose} colors={colors} label={exactBackLabel}
              accessibilityLabel={backAccessibilityLabel ?? mobileMessage(locale, "common.backTo", { label: exactBackLabel })}
              disabled={blocked} />
            <FilePreviewIdentity key={JSON.stringify([preview.revisionKey, preview.title, preview.sourceLabel])}
              colors={colors} locale={locale} title={preview.title} sourceLabel={preview.sourceLabel} />
          </View>
          {(pager || (source && onOpenImage && preview.kind === "image") || (!website && ((source && onAdd) || onShare))) &&
            <View style={styles.previewActions}>
              {source && onOpenImage && preview.kind === "image" && <Action label={mobileMessage(locale, "preview.gallery")}
                accessibilityLabel={mobileMessage(locale, "preview.openGalleryFor", { title: preview.title })} compact colors={colors}
                disabled={blocked} onPress={() => onOpenImage(source)} />}
              {!website && source && onAdd && <Action label={busy ? mobileMessage(locale, "preview.adding") : mobileMessage(locale, "common.add")}
                accessibilityLabel={mobileMessage(locale, "preview.addToComposer", { title: preview.title })} compact colors={colors}
                disabled={blocked || preview.kind === "loading"} onPress={() => onAdd(source)} />}
              {!website && onShare && <Action label={sharing ? mobileMessage(locale, "preview.sharing") : mobileMessage(locale, "common.share")}
                accessibilityLabel={mobileMessage(locale, "preview.shareTitle", { title: preview.title })} compact colors={colors}
                disabled={blocked || preview.kind === "loading"} onPress={onShare} />}
              {pager && <Action label={mobileMessage(locale, "files.preview.done")} compact colors={colors} disabled={blocked} onPress={requestClose} />}
            </View>}
        </View>
        {busy && <View accessibilityLiveRegion="polite" style={[styles.connectionNotice, { backgroundColor: colors.surface, borderColor: colors.border }]}>
          <ActivityIndicator color={colors.accent} />
          <Text style={[styles.caption, styles.fill, { color: colors.muted }]}>{mobileMessage(locale, "preview.addingVerified")}</Text>
        </View>}
        {sharing && <View accessibilityLiveRegion="polite" style={[styles.connectionNotice, { backgroundColor: colors.surface, borderColor: colors.border }]}>
          <ActivityIndicator color={colors.accent} />
          <Text style={[styles.caption, styles.fill, { color: colors.muted }]}>{formatMobileFileShareProgress(shareProgress, locale)}</Text>
        </View>}
        {!website && shareError && <Text accessibilityRole="alert" accessibilityLiveRegion="polite"
          style={[styles.warning, { color: colors.negative }]}>{shareError}</Text>}
        {!website && (textActions.error || textActions.copyResult || textActions.busy) && <Text accessibilityRole={textActions.error ? "alert" : "text"} accessibilityLiveRegion="polite"
          style={[styles.caption, { padding: 12, color: textActions.error ? colors.negative : colors.muted }]}>{textActions.error || mobileMessage(locale,
            textActions.busy ? textActions.quoting ? "preview.adding" : "files.presentation.copying" : textActions.copyResult === "copied" ? "files.presentation.copied"
              : textActions.copyResult === "unknown" ? "files.presentation.copyUnknown" : textActions.copyResult === "busy" ? "files.presentation.copyBusy" : "files.presentation.copyFailed")}</Text>}
        {textActions.busy && <Action label={mobileMessage(locale, "common.cancel")} colors={colors} onPress={textActions.cancel} />}
        {!website && <View style={[styles.previewMetadata, { borderColor: colors.border, backgroundColor: colors.surface }]}>
          <Text selectable style={[styles.caption, { color: colors.muted }]}>{preview.mediaType} · {formatByteSize(preview.byteSize)}</Text>
          {preview.kind === "text" && <Text style={[styles.caption, { color: colors.muted }]}>
            {mobileMessage(locale, "preview.textMetadata", {
              language: preview.languageId || mobileMessage(locale, "preview.plainText"),
              lines: preview.totalLines,
              start: preview.startByte.toString(10),
              end: (preview.pages ? preview.byteSize : preview.endByte).toString(10)
            })}
          </Text>}
          {preview.kind === "media" && <Text accessibilityRole={mediaStatus?.state === "error" ? "alert" : "text"}
            accessibilityLiveRegion={mediaStatus?.state === "error" ? "assertive" : "polite"}
            style={[styles.caption, { color: mediaStatus?.state === "error" ? colors.negative : colors.muted }]}>
            {formatMobileMediaPlayerStatus(mediaStatus, preview.mediaKind, locale)}
          </Text>}
          {preview.kind === "pdf" && <Text accessibilityRole={pdfStatus?.state === "error" ? "alert" : "text"}
            accessibilityLiveRegion={pdfStatus?.state === "error" ? "assertive" : "polite"}
            style={[styles.caption, { color: pdfStatus?.state === "error" ? colors.negative : colors.muted }]}>
            {formatMobilePdfViewerStatus(pdfStatus, locale)}
          </Text>}
          {preview.kind === "model" && <Text accessibilityRole={modelStatus?.state === "error" ? "alert" : "text"}
            accessibilityLiveRegion={modelStatus?.state === "error" ? "assertive" : "polite"}
            style={[styles.caption, { color: modelStatus?.state === "error" ? colors.negative : colors.muted }]}>
            {formatMobileModelViewerStatus(modelStatus, locale)}
          </Text>}
        </View>}
        <MobileFilesPreviewPager pager={pager} colors={colors} locale={locale} disabled={blocked} hideControls={website}
          copyLabel={copying ? mobileMessage(locale, "files.presentation.copying") : copyLabel}
          copyStatus={copyStatus} onCopy={onCopy} onNavigate={onNavigate}
          canSwipe={mobileFilesPreviewCanSwipe(preview, textView?.identity === previewIdentity && textView?.view === "source")}>
        {preview.kind === "loading" ? <Centered label={exactLoadingLabel} colors={colors} />
          : preview.kind === "image" ? <ScrollView style={styles.fill} contentContainerStyle={styles.imagePreviewContainer}>
            <Image source={{ uri: preview.dataUri }} accessibilityLabel={preview.altText} resizeMode="contain" style={styles.imagePreview} />
            {(preview.widthPixels > 0 || preview.heightPixels > 0) && <Text style={[styles.caption, { color: colors.muted }]}>
              {mobileMessage(locale, "preview.imageDimensions", {
                width: preview.widthPixels,
                height: preview.heightPixels
              })}
            </Text>}
          </ScrollView>
          : preview.kind === "media" ? preview.mediaKind === "audio" && preview.audioMetadata
            ? <ScrollView style={styles.fill} contentContainerStyle={styles.audioPreviewContainer}>
            <MobileAudioMetadataCard
              metadata={preview.audioMetadata}
              ownerKey={audioArtwork.ownerKey ?? JSON.stringify(["unavailable-audio", preview.leaseId])}
              actualDuration={mediaStatus?.duration ?? undefined}
              artwork={audioArtwork.artwork}
              colors={colors} locale={locale} enabled={!blocked && audioArtwork.ownerKey !== undefined}
              onArtworkDecoded={audioArtwork.onDecoded} onArtworkError={audioArtwork.onError}
              onCopyDescription={async (_text, signal) => {
                const result = await filesClipboard.copy(client.prepareAudioDescriptionCopy(preview), signal);
                signal.throwIfAborted();
                if (result !== "copied") throw new Error(mobileMessage(locale,
                  result === "unknown" ? "files.presentation.copyUnknown" : result === "busy" ? "files.presentation.copyBusy" : "files.presentation.copyFailed"));
              }} />
            {mediaPlayer}
          </ScrollView>
            : <View style={styles.mediaPreviewContainer}>{mediaPlayer}</View>
          : preview.kind === "pdf" ? <View style={styles.pdfPreviewContainer}>
            <MobilePdfViewer
              key={preview.leaseId}
              accent={colors.accent}
              background={colors.background}
              border={colors.border}
              byteSize={preview.localByteSize}
              fileName={preview.fileName}
              ink={colors.ink}
              instanceId={preview.leaseId}
              locale={locale}
              muted={colors.muted}
              onStatusChange={setPdfStatus}
              rangeIndex={preview.rangeIndex}
              readerSignal={preview.readerSignal}
              sha256Hex={preview.sha256Hex}
              style={styles.pdfPreview}
              surface={colors.surface}
              title={preview.title}
              uri={preview.uri}
            />
          </View>
          : preview.kind === "model" ? <View style={styles.modelPreviewContainer}>
            <MobileModelViewer
              key={preview.leaseId}
              accent={colors.accent}
              background={colors.background}
              border={colors.border}
              ink={colors.ink}
              lease={preview}
              locale={locale}
              muted={colors.muted}
              onStatusChange={setModelStatus}
              style={styles.modelPreview}
              surface={colors.surface}
              title={preview.title}
            />
          </View>
          : preview.kind === "text" ? <MobileFileTextPreview key={preview.revisionKey + "/" + preview.focusLine + "/" + preview.focusColumn}
            preview={preview} locale={locale} colors={colors} client={client} onViewChange={onTextViewChange}
            themePreference={mobileThemePreferences?.snapshot?.preference ?? "system"}
            copyText={async (index, signal) => filesClipboard.copy(await client.prepareFileTextSourceCopy(preview, signal, index), signal)}
            workspaceBrowser={workspaceHtmlNavigation ? { clipboard: filesClipboard } : undefined} actions={{ ...textActions, busy: blocked || !textActions.available }} />
          : <View style={styles.previewMessage}>
            <Text accessibilityRole="alert" style={[styles.label, { color: preview.kind === "error" ? colors.negative : colors.ink }]}>
              {mobileMessage(locale, preview.kind === "error" ? "preview.unavailable" : "preview.noInApp")}
            </Text>
            <Text selectable style={[styles.description, { color: colors.muted }]}>{typeof preview.reason === "string"
              ? preview.reason : mobileMessage(locale, onShare ? "preview.pdfOversizeShare" : "preview.pdfOversize",
                { limit: preview.reason.limitMiB })}</Text>
            {preview.kind === "error" && onRetry && <Action label={mobileMessage(locale, "common.retry")} colors={colors}
              disabled={blocked} onPress={onRetry} />}
          </View>}
        </MobileFilesPreviewPager>
      </>}
    </SafeAreaView>;
  return <Modal visible={preview !== undefined} animationType="slide" onRequestClose={requestClose}>
    {/* The iOS modal has its own native view hierarchy and safe area. */}
    {Platform.OS === "ios" ? <SafeAreaProvider>{contents}</SafeAreaProvider> : contents}
  </Modal>;
}

function formatMobilePdfViewerStatus(
  status: MobilePdfViewerStatus | undefined,
  locale: MobileSupportedLocale
): string {
  if (!status) return mobileMessage(locale, "preview.status.preparingPdf");
  if (status.state === "error") return status.error || mobileMessage(locale, "preview.pdfError");
  if (status.state === "password") return mobileMessage(locale, "preview.pdfPassword");
  if (status.state === "suspended") return mobileMessage(locale, "preview.status.pdfSuspended");
  if (status.state === "recovering") return mobileMessage(locale, "preview.status.pdfRecovering");
  if (status.state === "ready") return mobileMessage(locale, "preview.status.pdfReady");
  if (status.state === "receiving") return mobileMessage(locale, "preview.status.receivingPdf");
  if (status.state === "document" || status.state === "complete") {
    return mobileMessage(locale, status.state === "document"
      ? "preview.status.pdfDocument" : "preview.status.pdfComplete", {
      pages: status.pageCount,
      page: status.currentPage,
      zoom: status.zoomPercent
    });
  }
  return mobileMessage(locale, "preview.status.renderingPdf", {
    rendered: status.renderedPages,
    pages: status.pageCount
  });
}

function formatMobileModelViewerStatus(
  status: MobileModelViewerStatus | undefined,
  locale: MobileSupportedLocale
): string {
  if (!status) return mobileMessage(locale, "preview.status.preparingModel");
  if (status.state === "error") return status.error || mobileMessage(locale, "preview.modelError");
  if (status.state === "suspended") return mobileMessage(locale, "preview.status.modelSuspended");
  if (status.state === "recovering") return mobileMessage(locale, "preview.status.modelRecovering");
  if (status.state === "ready") return mobileMessage(locale, "preview.status.modelReady");
  if (status.state === "receiving") return mobileMessage(locale, "preview.status.receivingModel");
  if (status.state === "loading") return mobileMessage(locale, "preview.status.loadingModelFiles", {
    files: status.fileCount,
    kind: mobileMessage(locale, status.fileCount === 1 ? "preview.status.file" : "preview.status.files")
  });
  return mobileMessage(locale, "preview.status.modelComplete", {
    files: status.fileCount,
    kind: mobileMessage(locale, status.fileCount === 1 ? "preview.status.file" : "preview.status.files"),
    zoom: status.zoomPercent
  });
}

function formatMobileMediaPlayerStatus(
  status: MobileMediaPlayerStatus | undefined,
  kind: "audio" | "video",
  locale: MobileSupportedLocale
): string {
  if (!status) return mobileMessage(locale, "preview.status.preparingMedia", {
    kind: mobileMessage(locale, kind === "video" ? "preview.video" : "preview.audio")
  });
  if (status.state === "error") return status.error || mobileMessage(locale, "preview.mediaError");
  if (status.state === "suspended") return mobileMessage(locale, "preview.status.mediaSuspended");
  if (status.state === "recovering") return mobileMessage(locale, "preview.status.mediaRecovering");
  const current = status.currentTime === null ? undefined : formatMediaTime(status.currentTime);
  const duration = status.duration === null ? undefined : formatMediaTime(status.duration);
  const progress = current && duration ? `· ${current} / ${duration}` : current ? `· ${current}` : "";
  if (status.state === "ready") return mobileMessage(locale, "preview.status.ready", { time: progress }).trim();
  if (status.state === "playing") return mobileMessage(locale, "preview.status.playing", { time: progress }).trim();
  if (status.state === "paused") return mobileMessage(locale, "preview.status.paused", { time: progress }).trim();
  if (status.state === "waiting") return mobileMessage(locale, "preview.status.waiting", { time: progress }).trim();
  if (status.state === "ended") return mobileMessage(locale, "preview.status.ended", { time: progress }).trim();
  return mobileMessage(locale, "preview.status.unavailable");
}

function formatMediaTime(value: number): string {
  const seconds = Math.max(0, Math.floor(value));
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, "0")}`;
}

function fileSearchResultKey(result: MobileFileSearchResult, index: number): string {
  if (result.kind === "artifact") return `artifact:${result.artifact.artifactId}`;
  if (result.kind === "workspace-name") return `name:${result.relativePath}`;
  return `content:${result.match.relativePath}:${result.match.range?.startByte.toString(10) ?? index}:${index}`;
}

function shareableBlobSize(byteSize: bigint | undefined): boolean {
  return byteSize !== undefined && byteSize >= 0n
    && byteSize <= BigInt(MOBILE_FILE_SHARE_MAXIMUM_BYTES);
}

function shareableFileSearchResult(result: MobileFileSearchResult): boolean {
  if (result.kind === "artifact") return shareableBlobSize(result.artifact.blob?.byteSize);
  if (result.kind === "workspace-content") return shareableBlobSize(workspaceSearchEntryRevision(result.match)?.byteSize);
  return true;
}

function shareableMobileFilesSource(source: MobileFilesComposerSource): boolean {
  if (source.kind === "artifact") return shareableBlobSize(source.artifact.blob?.byteSize);
  if (source.kind === "workspace-entry") {
    return source.entry.kind === FileKind.REGULAR && shareableBlobSize(source.entry.revision?.byteSize);
  }
  return shareableFileSearchResult(source.result);
}

function formatMobileFileShareProgress(
  progress: MobileFileShareProgress | undefined,
  locale: MobileSupportedLocale
): string {
  if (!progress) return mobileMessage(locale, "task.share.preparing");
  if (progress.phase === "dispatching") return mobileMessage(locale, "task.share.opening");
  return mobileMessage(locale, progress.phase === "verifying" ? "task.share.verifying" : "task.share.downloading", {
    completed: formatByteSize(BigInt(progress.bytesCompleted)),
    total: formatByteSize(BigInt(progress.totalBytes))
  });
}


function ModeTab({ label, selected, onPress, colors, disabled }: {
  label: string; selected: boolean; onPress: () => void; colors: Colors; disabled?: boolean;
}) {
  return <Pressable accessibilityRole="tab" accessibilityLabel={label} accessibilityState={{ selected, disabled }}
    disabled={disabled} onPress={onPress}
    style={[styles.modeTab, disabled && styles.disabled,
      { borderColor: selected ? colors.accent : colors.surface, backgroundColor: selected ? colors.brandBackground : colors.surface }]}>
    <Text style={[styles.modeTabText, { color: colors.ink }]}>{label}</Text>
  </Pressable>;
}

function MobileComposerAtomChips({ atoms, colors, locale, disabled, onOpen }: {
  readonly atoms: readonly MobileComposerAtom[];
  readonly colors: Colors;
  readonly locale: MobileSupportedLocale;
  readonly disabled: boolean;
  readonly onOpen: (atomId: string) => void;
}) {
  if (atoms.length === 0) return null;
  return <ScrollView horizontal keyboardShouldPersistTaps="handled"
    accessibilityLabel={mobileMessage(locale, "composer.atoms.title")} contentContainerStyle={styles.mentionChips}
    showsHorizontalScrollIndicator={false}>
    {atoms.map((atom) => {
      const action = atom.kind === "quote" || atom.kind === "file-quote" ? mobileMessage(locale, "composer.atoms.viewQuote")
        : atom.kind === "route-reference" ? mobileMessage(locale, "composer.atoms.viewKind", {
          kind: mobileMessage(locale, atom.routeKind === "project" ? "composer.atoms.projectLink"
            : atom.routeKind === "path" ? "composer.atoms.workspacePath" : "composer.atoms.taskLink")
        }) : mobileMessage(locale, "composer.atoms.editPaste");
      return <Pressable key={atom.atomId} accessibilityRole="button"
      accessibilityLabel={`${action}: ${mobileComposerRichAtomLabel(atom, locale)}`}
      accessibilityHint={mobileMessage(locale, "composer.atoms.openHint")}
      accessibilityState={{ disabled }} disabled={disabled} onPress={() => onOpen(atom.atomId)}
      style={[styles.mentionChip, { borderColor: colors.border, backgroundColor: colors.brandBackground },
        disabled && styles.disabled]}>
      <Text style={[styles.mentionChipText, { color: colors.ink }]} numberOfLines={1}>
        {mobileComposerRichAtomLabel(atom, locale)} · {mobileMessage(locale, atom.kind === "pasted-text" ? "common.edit" : "common.open")}
      </Text>
    </Pressable>;
    })}
  </ScrollView>;
}

function MobileAttachmentTray({ attachments, colors, locale, disabled, busy, imageMetadataOnly, pendingCount = 0, onPreview, onRemove }: {
  attachments: readonly MobileComposerAttachment[];
  imageMetadataOnly?: boolean;
  colors: Colors;
  locale: MobileSupportedLocale;
  disabled: boolean;
  busy: boolean;
  pendingCount?: number;
  onPreview: (attachmentId: string) => void;
  onRemove: (attachmentId: string) => void;
}) {
  if (attachments.length === 0 && pendingCount === 0) return null;
  return <View accessibilityLabel={mobileMessage(locale, "attachments.title")} style={styles.attachmentTray}>
    {imageMetadataOnly && attachments.some(item => item.kind === "image") && (
      <Text accessibilityLiveRegion="polite" style={[styles.caption, { color: colors.muted }]}>{mobileMessage(locale, "attachments.imageMetadataOnly")}</Text>
    )}
    {pendingCount > 0 && <View accessible accessibilityLiveRegion="polite"
      accessibilityLabel={mobileMessage(locale, "attachments.addingPasted", {
        count: pendingCount,
        kind: mobileMessage(locale, pendingCount === 1 ? "attachments.image" : "attachments.images")
      })}
      style={[styles.attachmentChip, { borderColor: colors.border, backgroundColor: colors.brandBackground }]}>
      <ActivityIndicator color={colors.accent} size="small" />
      <View style={styles.fill}>
        <Text style={[styles.attachmentName, { color: colors.ink }]} numberOfLines={1}>
          {mobileMessage(locale, "attachments.addingPasted", {
            count: pendingCount,
            kind: mobileMessage(locale, pendingCount === 1 ? "attachments.image" : "attachments.images")
          })}…
        </Text>
        <Text style={[styles.caption, { color: colors.muted }]} numberOfLines={1}>
          {mobileMessage(locale, "attachments.verifyingBatch")}
        </Text>
      </View>
    </View>}
    {attachments.map((attachment) => <View key={attachment.attachmentId}
      style={[styles.attachmentChip, { borderColor: colors.border, backgroundColor: colors.brandBackground }]}>
      <View style={styles.fill}>
        <Text style={[styles.attachmentName, { color: colors.ink }]} numberOfLines={1}>{attachment.fileName}</Text>
        <Text style={[styles.caption, { color: colors.muted }]} numberOfLines={1}>
          {mobileMessage(locale, attachment.kind === "image" ? "attachments.kindImage" : "attachments.kindFile")} · {formatMobileAttachmentBytes(attachment.byteSize)}
          {` · ${mobileMessage(locale, attachment.state === "uploaded" ? "attachments.uploaded" : "attachments.ready")}`}
        </Text>
      </View>
      {busy && attachment.state === "local" && <ActivityIndicator color={colors.accent} size="small" />}
      {attachment.kind === "image" && <Pressable accessibilityRole="button"
        accessibilityLabel={mobileMessage(locale, "attachments.previewImage", { name: attachment.fileName })}
        accessibilityHint={mobileMessage(locale, "attachments.previewHint")} disabled={disabled}
        onPress={() => onPreview(attachment.attachmentId)}
        style={[styles.attachmentPreview, disabled && styles.disabled]}>
        <Text style={[styles.attachmentPreviewText, { color: colors.accent }]}>{mobileMessage(locale, "common.open")}</Text>
      </Pressable>}
      <Pressable accessibilityRole="button" accessibilityLabel={mobileMessage(locale, "attachments.remove", { name: attachment.fileName })}
        accessibilityHint={mobileMessage(locale, "attachments.removeHint")} disabled={disabled}
        onPress={() => onRemove(attachment.attachmentId)} style={[styles.attachmentRemove, disabled && styles.disabled]}>
        <Text style={[styles.attachmentRemoveText, { color: colors.muted }]}>×</Text>
      </Pressable>
    </View>)}
  </View>;
}

function MobileVoiceAction({ voice, colors, locale, disabled }: {
  voice: MobileVoiceInputBinding;
  colors: Colors;
  locale: MobileSupportedLocale;
  disabled?: boolean;
}) {
  const longPressRef = useRef(false);
  const recording = voice.state === "starting" || voice.state === "listening";
  const submitting = voice.state === "submitting";
  const controlDisabled = voice.checking || submitting || !voice.busy && disabled === true;
  const label = submitting ? mobileMessage(locale, "voice.transcribing") : recording ? voice.elapsedLabel ?? "0:00"
    : voice.checking ? mobileMessage(locale, "voice.checking") : mobileMessage(locale, "voice.label");
  return <View style={{ flexShrink: 1, gap: 4 }}>
    {voice.speakerNotice !== undefined && <Text accessibilityLiveRegion="polite"
      style={{ color: voice.speakerNotice === "unavailable" ? colors.negative : colors.muted }}>
      {mobileSpeakerMessage(locale, voice.speakerNotice)}
    </Text>}
    <View style={styles.voiceControls}>
    <Pressable accessibilityRole="button" accessibilityLabel={recording
      ? mobileMessage(locale, "voice.stopLabel", { duration: label }) : label}
      accessibilityHint={mobileMessage(locale, "voice.hint")}
      accessibilityState={{ disabled: controlDisabled, busy: voice.busy }} disabled={controlDisabled}
      onPressIn={() => {
        longPressRef.current = false;
        if (!voice.busy) voice.prewarm();
      }}
      onLongPress={() => {
        if (voice.busy) return;
        longPressRef.current = true;
        void voice.start();
      }}
      onPressOut={() => {
        if (longPressRef.current) void voice.stop();
      }}
      onPress={() => {
        if (longPressRef.current) {
          longPressRef.current = false;
          return;
        }
        void voice.toggle();
      }}
      style={[styles.voiceButton, {
        borderColor: recording ? colors.negative : colors.border,
        backgroundColor: recording ? colors.brandBackground : controlDisabled ? colors.border : colors.accent
      }, controlDisabled && styles.disabled]}>
      {voice.checking ? <ActivityIndicator color={colors.muted} size="small" /> : <>
        {recording && <View style={[styles.voiceDot, { backgroundColor: colors.negative }]} />}
        <Text style={[styles.voiceLabel, { color: recording ? colors.ink : controlDisabled ? colors.muted : mobileAccentInk }]}>{label}</Text>
      </>}
    </Pressable>
    {voice.retryAudio && <Action label={mobileMessage(locale, "voice.retryAudio")} colors={colors} compact disabled={controlDisabled} onPress={() => void voice.retryAudio?.()} />}
    {voice.busy && <Action label={mobileMessage(locale, "voice.cancel")} colors={colors} compact danger onPress={() => void voice.cancel()} />}
    </View>
  </View>;
}

function Action({ label, accessibilityLabel = label, onPress, colors, disabled, compact, danger, testID }: {
  label: string; accessibilityLabel?: string; onPress: () => void; colors: Colors;
  disabled?: boolean; compact?: boolean; danger?: boolean; testID?: string;
}) {
  return <Pressable testID={testID} accessibilityRole="button" accessibilityLabel={accessibilityLabel} accessibilityState={{ disabled }} disabled={disabled} onPress={onPress}
    style={[styles.button, compact && styles.compact, { backgroundColor: disabled ? colors.border : danger ? colors.negative : colors.accent }]}>
    <Text style={[styles.buttonText, { color: disabled ? colors.muted : danger ? "#fff" : mobileAccentInk }]}>{label}</Text>
  </Pressable>;
}

function Back({ onPress, colors, label = "Tasks", accessibilityLabel, disabled }: {
  onPress: () => void; colors: Colors; label?: string; accessibilityLabel?: string; disabled?: boolean;
}) {
  return <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel ?? `Back to ${label.toLocaleLowerCase()}`}
    accessibilityState={{ disabled }} disabled={disabled} onPress={onPress} style={[styles.back, disabled && styles.disabled]}>
    <Text style={[styles.backText, { color: colors.accent }]}>‹  {label}</Text>
  </Pressable>;
}

function InformationRow({ label, value, colors, selectable }: {
  label: string; value: string; colors: Colors; selectable?: boolean;
}) {
  return <View style={styles.infoRow}>
    <Text style={[styles.infoLabel, { color: colors.muted }]}>{label}</Text>
    <Text selectable={selectable} style={[styles.infoValue, { color: colors.ink }]}>{value}</Text>
  </View>;
}

function Field({ label, value, onChange, placeholder, colors, autoCapitalize, keyboardType, editable, maxLength }: {
  label: string; value: string; onChange: (text: string) => void; placeholder: string; colors: Colors;
  autoCapitalize?: "none"; keyboardType?: "url" | "number-pad"; editable?: boolean; maxLength?: number;
}) {
  return <View style={styles.field}><Text style={[styles.caption, { color: colors.muted }]}>{label}</Text>
    <TextInput accessibilityLabel={label} value={value} onChangeText={onChange} placeholder={placeholder} placeholderTextColor={colors.muted}
      autoCapitalize={autoCapitalize} keyboardType={keyboardType} editable={editable} maxLength={maxLength}
      style={[styles.input, editable === false && styles.disabled,
        { color: colors.ink, backgroundColor: colors.surface, borderColor: colors.border }]} />
  </View>;
}
function AutomaticEntryChoice({ checked, disabled, onPress, colors, locale }: {
  checked: boolean; disabled: boolean; onPress: () => void; colors: Colors; locale: MobileSupportedLocale;
}) {
  return <Pressable accessibilityRole="checkbox" accessibilityState={{ checked, disabled }}
    accessibilityLabel={mobileMessage(locale, "connection.remember.accessibility")}
    disabled={disabled} onPress={onPress} style={[styles.choice, disabled && styles.disabled]}>
    <View style={[styles.choiceBox, { borderColor: checked ? colors.accent : colors.border, backgroundColor: checked ? colors.accent : colors.surface }]}>
      {checked && <Text style={styles.choiceCheck}>✓</Text>}
    </View>
    <View style={styles.fill}>
      <Text style={[styles.label, { color: colors.ink }]}>{mobileMessage(locale, "connection.remember.title")}</Text>
      <Text style={[styles.caption, { color: colors.muted }]}>{mobileMessage(locale, "connection.remember.description")}</Text>
    </View>
  </Pressable>;
}

function InboxCleared({ label, colors, celebrate }: { label: string; colors: Colors; celebrate: boolean }) {
  const reduced = useReducedMotion(true);
  return <View style={{ alignSelf: "center", paddingVertical: 12 }}>
    <Text accessibilityLiveRegion={celebrate ? "polite" : "none"} style={[styles.label, { color: celebrate ? colors.accent : colors.muted }]}>{label}</Text>
    {celebrate && !reduced && <InboxConfetti colors={colors} />}
  </View>;
}
function InboxConfetti({ colors }: { colors: Colors }) {
  const progress = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    const animation = Animated.timing(progress, { toValue: 1, duration: 720, useNativeDriver: true });
    animation.start(); return () => animation.stop();
  }, [progress]);
  return <View pointerEvents="none" accessible={false} importantForAccessibility="no-hide-descendants" style={StyleSheet.absoluteFill}>
    {[-65, -48, -32, -14, 14, 32, 48, 65].map((x, i) => <Animated.View key={x} style={{ position: "absolute", left: "50%", top: "50%",
      width: 4, height: i % 2 ? 4 : 7, backgroundColor: i % 2 ? colors.accent : colors.ink,
      opacity: progress.interpolate({ inputRange: [0, 0.6, 1], outputRange: [1, 1, 0] }), transform: [
        { translateX: progress.interpolate({ inputRange: [0, 1], outputRange: [0, x] }) },
        { translateY: progress.interpolate({ inputRange: [0, 0.55, 1], outputRange: [0, -18 - i % 3 * 8, 8] }) },
        { rotate: progress.interpolate({ inputRange: [0, 1], outputRange: ["0deg", x * 3 + "deg"] }) }
      ] }} />)}
  </View>;
}
function Banner({ text, colors }: { text: string; colors: Colors }) {
  return <Text accessibilityRole="alert" style={[styles.warning, { color: colors.negative, backgroundColor: colors.canvas ? colors.surface : undefined }]}>{text}</Text>;
}
function Notice({ text, colors, locale, onDismiss, dismissAccessibilityLabel }: {
  text: string; colors: Colors; locale: MobileSupportedLocale; onDismiss: () => void;
  dismissAccessibilityLabel?: string;
}) {
  return <View accessibilityLiveRegion="polite"
    style={[styles.connectionNotice, { backgroundColor: colors.brandBackground, borderColor: colors.accent }]}>
    <Text style={[styles.caption, styles.fill, { color: colors.ink }]}>{text}</Text>
    <Pressable accessibilityRole="button"
      accessibilityLabel={dismissAccessibilityLabel ?? mobileMessage(locale, "composer.dismissNotice")} onPress={onDismiss}
      style={styles.inlineTouchAction}><Text style={[styles.caption, { color: colors.accent }]}>{mobileMessage(locale, "common.dismiss")}</Text></Pressable>
  </View>;
}
function Centered({ label, colors }: { label: string; colors: Colors }) {
  return <View style={styles.center}><ActivityIndicator color={colors.accent} /><Text style={[styles.description,
    { color: colors.muted, backgroundColor: colors.canvas ? colors.surface : undefined }]}>{label}</Text></View>;
}
function StartupLoading({ colors, dark, locale }: { colors: Colors; dark: boolean; locale: MobileSupportedLocale }) {
  const label = mobileMessage(locale, "shell.loading");
  return <View accessibilityRole="progressbar" accessibilityLabel={label} style={styles.startupLoading}>
    <View style={styles.loadingArtwork} accessible={false}>
      <SvgXml xml={mobileLoadingIllustration(dark ? "dark" : "light")} width="100%" height="100%" preserveAspectRatio="xMidYMid meet" />
    </View>
    <Text style={[styles.description, { color: colors.muted }]}>{label}</Text>
  </View>;
}
function focusNative(ref: RefObject<View | null>): void {
  const node = ref.current ? findNodeHandle(ref.current) : null;
  if (node !== null) setTimeout(() => AccessibilityInfo.setAccessibilityFocus(node), 0);
}
function errorText(error: unknown, locale?: MobileSupportedLocale): string {
  return error instanceof Error ? error.message : locale ? mobileMessage(locale, "common.error") : "The Joko node is unavailable.";
}

function sameMobileAttachmentControls(
  left: MobileAttachmentControls | undefined,
  right: MobileAttachmentControls
): boolean {
  return left !== undefined && left.profileId === right.profileId
    && left.surfaceOwnerKey === right.surfaceOwnerKey
    && sameMobileAttachmentPolicy(left.policy, right.policy);
}

function sameMobileAttachmentPolicy(left: MobileAttachmentPolicy, right: MobileAttachmentPolicy): boolean {
  return left.images === right.images && left.files === right.files
    && left.maximumItems === right.maximumItems && left.maximumBytes === right.maximumBytes
    && sameStrings(left.imageMediaTypes, right.imageMediaTypes)
    && sameStrings(left.fileMediaTypes, right.fileMediaTypes);
}

function sameMobileNewTaskEditableDraft(
  left: MobileNewTaskEditableDraft,
  right: MobileNewTaskEditableDraft
): boolean {
  return left.targetId === right.targetId && left.name === right.name
    && mobileComposerDraftsEqual(left.input, right.input);
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function sameComposerSelection(
  left: MobileComposerSelection | undefined,
  right: MobileComposerSelection | undefined
): boolean {
  return left !== undefined && right !== undefined && left.start === right.start && left.end === right.end;
}

function sameRuntimeCommandActivation(
  left: MobileRuntimeCommandActivation | undefined,
  right: MobileRuntimeCommandActivation | undefined
): boolean {
  return left !== undefined && right !== undefined && left.from === right.from && left.to === right.to
    && left.caret === right.caret && left.query === right.query;
}

function boundedComposerSelection(
  selection: MobileComposerSelection,
  textLength: number
): MobileComposerSelection {
  const start = Math.max(0, Math.min(selection.start, selection.end, textLength));
  const end = Math.max(start, Math.min(Math.max(selection.start, selection.end), textLength));
  return { start, end };
}
function savedStatus(profile: SavedMobileConnection, locale: MobileSupportedLocale): string {
  switch (profile.credentialState) {
    case "checking": return mobileMessage(locale, "connection.status.checking");
    case "available": return mobileMessage(locale, "connection.status.available");
    case "missing": return mobileMessage(locale, "connection.status.missing");
    case "unreadable": return mobileMessage(locale, "connection.status.unreadable");
    case "unavailable": return mobileMessage(locale, "connection.status.unavailable");
    case "identity-conflict": return mobileMessage(locale, "connection.status.identityConflict");
    case "offline": return mobileMessage(locale, "connection.status.offline");
    default: return mobileMessage(locale, "connection.status.unchecked");
  }
}
function connectionStateLabel(value: ConnectionState, locale: MobileSupportedLocale): string {
  switch (value) {
    case ConnectionState.PAIRING: return mobileMessage(locale, "connections.state.pairing");
    case ConnectionState.CONNECTED: return mobileMessage(locale, "connections.state.connected");
    case ConnectionState.DISCONNECTED: return mobileMessage(locale, "connections.state.disconnected");
    case ConnectionState.REVOKED: return mobileMessage(locale, "connections.state.revoked");
    case ConnectionState.LOGGED_OUT: return mobileMessage(locale, "connections.state.loggedOut");
    default: return mobileMessage(locale, "connections.state.unknown");
  }
}
function deviceKindLabel(value: DeviceKind, locale: MobileSupportedLocale): string {
  switch (value) {
    case DeviceKind.WEB: return mobileMessage(locale, "devices.kind.web");
    case DeviceKind.DESKTOP: return mobileMessage(locale, "devices.kind.desktop");
    case DeviceKind.SERVICE: return mobileMessage(locale, "devices.kind.service");
    case DeviceKind.MOBILE: return mobileMessage(locale, "devices.kind.mobile");
    default: return mobileMessage(locale, "devices.kind.unknown");
  }
}
function deviceStatusLabel(revoked: boolean, presence: DevicePresenceState, locale: MobileSupportedLocale): string {
  if (revoked) return mobileMessage(locale, "devices.status.revoked");
  if (presence === DevicePresenceState.ONLINE) return mobileMessage(locale, "devices.status.online");
  if (presence === DevicePresenceState.OFFLINE) return mobileMessage(locale, "devices.status.offline");
  return mobileMessage(locale, "devices.status.unknown");
}
function timestampLabel(value: { readonly seconds: bigint; readonly nanos: number } | undefined, locale: MobileSupportedLocale): string {
  if (value === undefined) return mobileMessage(locale, "common.never");
  const milliseconds = Number(value.seconds) * 1_000 + value.nanos / 1_000_000;
  if (!Number.isFinite(milliseconds)) return mobileMessage(locale, "common.unknown");
  return new Date(milliseconds).toLocaleString(locale);
}
function formatByteSize(value: bigint): string {
  if (value < 0n) return "unknown size";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = Number(value);
  if (!Number.isFinite(size)) return `${value.toString(10)} B`;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1; }
  return `${unit === 0 ? Math.trunc(size) : size.toFixed(size >= 10 ? 1 : 2)} ${units[unit]}`;
}
function sessionState(value: number, locale: MobileSupportedLocale): string {
  const key = [
    "home.state.unknown",
    "home.state.creating",
    "home.state.idle",
    "home.state.running",
    "home.state.waiting",
    "home.state.detached",
    "home.state.recovering",
    "home.state.archived",
    "home.state.closing",
    "home.state.closed",
    "home.state.error"
  ] as const;
  return mobileMessage(locale, key[value] ?? "home.state.unknown");
}
function queueState(value: QueueItemState, locale: MobileSupportedLocale): string {
  switch (value) {
    case QueueItemState.ACCEPTED: return mobileMessage(locale, "task.queueState.accepted");
    case QueueItemState.DISPATCHING: return mobileMessage(locale, "task.queueState.dispatching");
    case QueueItemState.BACKEND_ACCEPTED: return mobileMessage(locale, "task.queueState.backendAccepted");
    case QueueItemState.DISPATCH_UNKNOWN: return mobileMessage(locale, "task.queueState.dispatchUnknown");
    case QueueItemState.COMPLETED: return mobileMessage(locale, "task.queueState.completed");
    case QueueItemState.CANCELLED: return mobileMessage(locale, "task.queueState.cancelled");
    case QueueItemState.FAILED: return mobileMessage(locale, "task.queueState.failed");
    default: return mobileMessage(locale, "task.queueState.unknown");
  }
}

function MobileTaskLetter({ label, body, colors, children }: { label: string; body: string; colors: Colors; children?: ReactNode }) {
  const [expanded, setExpanded] = useState(false);
  return <>
    <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ expanded }}
      onPress={() => setExpanded(value => !value)} style={styles.inlineTouchAction}>
      <Text numberOfLines={1} style={[styles.caption, { color: colors.accent }]}>{expanded ? "▾ " : "▸ "}{label}</Text>
      {!expanded && <Text numberOfLines={1} style={[styles.body, { color: colors.ink }]}>{body.trimStart().split("\n", 1)[0]?.trimEnd()}</Text>}
    </Pressable>
    {expanded && (children ?? <Text selectable style={[styles.body, { color: colors.ink }]}>{body}</Text>)}
  </>;
}

function queueItemSummary(item: QueueItem, locale: MobileSupportedLocale): string {
  return mobileInputSummary(item.input).trim() || mobileMessage(locale, "task.queueFallback");
}

const styles = StyleSheet.create({
  root: { flex: 1 }, fill: { flex: 1 }, screen: { padding: 20, gap: 14, paddingBottom: 36 },
  title: { fontSize: 26, fontWeight: "700" },
  description: { fontSize: 15, lineHeight: 22 }, caption: { fontSize: 13, lineHeight: 18 },
  label: { fontSize: 16, fontWeight: "600" }, body: { fontSize: 15, lineHeight: 22 },
  section: { fontSize: 13, fontWeight: "700", marginTop: 12, textTransform: "uppercase" },
  field: { gap: 7 }, input: { borderWidth: 1, borderRadius: mobileRadius.control, minHeight: 48, paddingHorizontal: 14, fontSize: 16 },
  choice: { minHeight: 48, flexDirection: "row", alignItems: "flex-start", gap: 12 },
  choiceBox: { width: 24, height: 24, borderWidth: 1, borderRadius: 0, alignItems: "center", justifyContent: "center", marginTop: 1 },
  choiceCheck: { color: mobileAccentInk, fontSize: 16, fontWeight: "800", lineHeight: 18 }, disabled: { opacity: 0.55 },
  search: { marginHorizontal: 16, marginVertical: 10 },
  searchRow: { minHeight: 50, marginHorizontal: 16, marginTop: 6, flexDirection: "row", alignItems: "center", gap: 10 },
  searchInput: { flex: 1 },
  searchPartial: { marginHorizontal: 16, marginTop: 4, borderWidth: 1, borderRadius: mobileRadius.control, paddingHorizontal: 12, paddingVertical: 8 },
  filterRow: { minHeight: 44, paddingHorizontal: 16, paddingVertical: 4, flexDirection: "row", alignItems: "center", gap: 8 },
  filterChip: { minHeight: 44, minWidth: 72, borderWidth: 1, borderRadius: mobileRadius.control, paddingHorizontal: 14, alignItems: "center", justifyContent: "center" },
  warning: { paddingHorizontal: 16, paddingVertical: 8, fontSize: 14, lineHeight: 20 },
  card: { borderWidth: 1, borderRadius: mobileRadius.panel, padding: 16, gap: 6 },
  notice: { borderWidth: 1, borderRadius: mobileRadius.panel, padding: 14, flexDirection: "row", alignItems: "center", gap: 12 },
  modeTabs: { borderWidth: 1, borderRadius: mobileRadius.control, padding: 4, flexDirection: "row", gap: 4 },
  modeTab: { flex: 1, minHeight: 44, borderWidth: 1, borderRadius: 0, alignItems: "center", justifyContent: "center", paddingHorizontal: 8 },
  modeTabText: { fontSize: 14, fontWeight: "700" },
  sectionHeader: { minHeight: 44, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 },
  statusTitle: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 },
  homeTaskTitle: { flex: 1, minWidth: 0 },
  taskUnreadDot: { width: 7, height: 7, borderRadius: mobileRadius.pip },
  badge: { borderRadius: 0, overflow: "hidden", paddingHorizontal: 9, paddingVertical: 4, fontSize: 11, fontWeight: "700" },
  actionRow: { flexDirection: "row", flexWrap: "wrap", gap: 8, paddingTop: 6 },
  button: { minHeight: 48, borderRadius: mobileRadius.control, alignItems: "center", justifyContent: "center", paddingHorizontal: 18, paddingVertical: 10 },
  buttonText: { fontSize: 15, fontWeight: "700" }, compact: { minHeight: 44 },
  header: { padding: 16, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 },
  homeHeader: { minHeight: 72, paddingHorizontal: 16, paddingVertical: 10, flexDirection: "row", alignItems: "center", gap: 12 },
  homeTitle: { flex: 1, minWidth: 0, alignItems: "center" },
  homeTitleText: { maxWidth: "100%", fontSize: 20, lineHeight: 25, fontWeight: "700" },
  headerIconButton: { width: 44, height: 44, borderWidth: 1, borderRadius: mobileRadius.control, alignItems: "center", justifyContent: "center" },
  headerIcon: { fontSize: 21, lineHeight: 24, fontWeight: "700" },
  connectionNotice: { marginHorizontal: 16, marginBottom: 8, borderWidth: 1, borderRadius: mobileRadius.panel, padding: 12, flexDirection: "row", alignItems: "center", gap: 10 },
  statusDot: { width: 9, height: 9, borderRadius: mobileRadius.pip },
  stackHeader: { paddingHorizontal: 16, paddingTop: 8, gap: 6 },
  modalBackdrop: { position: "absolute", inset: 0, backgroundColor: "rgba(0,0,0,0.38)" },
  homeDrawer: { flex: 1, paddingHorizontal: 16, paddingBottom: 12, gap: 4 },
  drawerHeading: { paddingHorizontal: 8, paddingTop: 18, paddingBottom: 20, gap: 5 },
  drawerTitleRow: { flexDirection: "row", alignItems: "flex-start", gap: 12, paddingHorizontal: 8, paddingTop: 12 },
  drawerClose: { width: 44, height: 44, borderRadius: mobileRadius.control, alignItems: "center", justifyContent: "center" },
  drawerSpacer: { flex: 1 },
  menuRow: { minHeight: 58, borderBottomWidth: 1, paddingHorizontal: 8, paddingVertical: 10, flexDirection: "row", alignItems: "center", gap: 10 },
  back: { minHeight: 44, justifyContent: "center" },
  backText: { fontSize: 16, fontWeight: "600" }, list: { padding: 16, gap: 8, flexGrow: 1 },
  row: { borderWidth: 1, borderRadius: mobileRadius.panel, minHeight: 68, paddingLeft: 14, flexDirection: "row", alignItems: "center", gap: 8, marginBottom: 8 },
  sessionRowBody: { flex: 1, minHeight: 66, flexDirection: "row", alignItems: "center", paddingVertical: 12 },
  rowOptions: { width: 52, minHeight: 66, alignItems: "center", justifyContent: "center" },
  rowOptionsText: { fontSize: 16, letterSpacing: -1 },
  listSectionTitle: { paddingHorizontal: 4, paddingTop: 10, paddingBottom: 8, fontSize: 13, fontWeight: "700", textTransform: "uppercase" },
  homeProjectHeading: { flexDirection: "row", alignItems: "center", borderTopWidth: 2, borderBottomWidth: 2 },
  homeProjectHeader: { minHeight: 44, flexDirection: "row", alignItems: "center", paddingRight: 10 },
  homeProjectChevron: { width: 7, height: 7, borderRightWidth: 1.5, borderBottomWidth: 1.5 },
  homeProjectDragHandle: { width: 44, minHeight: 44, alignItems: "center", justifyContent: "center" },
  homeProjectFooter: { minHeight: 44, justifyContent: "center", paddingHorizontal: 8 },
  chevron: { fontSize: 28 }, center: { flex: 1, alignItems: "center", justifyContent: "center", gap: 10, padding: 24 },
  startupLoading: { flex: 1, alignItems: "center", justifyContent: "center", gap: 16, padding: 24 },
  loadingArtwork: { width: "82%", maxWidth: 420, height: 360 },
  infoRow: { minHeight: 42, flexDirection: "row", alignItems: "flex-start", gap: 12, paddingVertical: 6 },
  infoLabel: { width: 92, fontSize: 13, lineHeight: 20, fontWeight: "600" },
  infoValue: { flex: 1, fontSize: 14, lineHeight: 20 },
  devices: { flexGrow: 0, maxHeight: 50 }, deviceList: { paddingHorizontal: 16, gap: 8 },
  deviceChip: { minHeight: 44, justifyContent: "center", borderWidth: 1, borderRadius: mobileRadius.control, overflow: "hidden", paddingHorizontal: 12, paddingVertical: 8 },
  message: { borderWidth: 1, borderRadius: mobileRadius.control, padding: 14, gap: 6, marginBottom: 8 },
  partnerReply: { borderWidth: 0, padding: 0, borderRadius: 0 },
  inlineCardMessage: { borderWidth: 0, padding: 0, backgroundColor: "transparent" },
  messageFocused: { borderWidth: 2 },
  messageImages: { gap: 8, paddingTop: 4 },
  messageImageTile: { minHeight: 58, borderWidth: 1, borderRadius: mobileRadius.control, paddingHorizontal: 12, paddingVertical: 8,
    flexDirection: "row", alignItems: "center", gap: 10 },
  messageImageGlyph: { fontSize: 24, color: "#ff9800" },
  messageActions: { minHeight: 44, flexDirection: "row", alignItems: "center", gap: 18 },
  inlineTouchAction: { minHeight: 44, justifyContent: "center" },
  historyActions: { gap: 8 },
  timelineLatestAction: { position: "absolute", right: 12, bottom: 12 },
  queue: { paddingHorizontal: 18, paddingVertical: 6 }, pending: { paddingHorizontal: 12, flexWrap: "wrap", flexDirection: "row", alignItems: "center" },
  queueRegion: { maxHeight: 272, paddingHorizontal: 12, paddingBottom: 8, gap: 6 },
  queueScroll: { flexGrow: 0 },
  queueList: { gap: 8 },
  queueCard: { borderWidth: 1, borderRadius: mobileRadius.control, paddingHorizontal: 12, paddingVertical: 9, gap: 4 },
  queueActions: { flexDirection: "row", flexWrap: "wrap", gap: 7, paddingTop: 3 },
  queueEditBanner: { minHeight: 52, borderTopWidth: 1, paddingHorizontal: 12, paddingVertical: 4, flexDirection: "row", alignItems: "center", gap: 10 },
  interactionAwaiting: { minHeight: 68, borderTopWidth: 1, paddingHorizontal: 14, paddingVertical: 9, flexDirection: "row", alignItems: "center", gap: 12 },
  pendingReceipt: { gap: 4, paddingVertical: 4 },
  composer: { borderTopWidth: 1, paddingHorizontal: 12, paddingBottom: 8 },
  partnerWorkingFrame: { paddingHorizontal: 12 },
  composerResizeHandle: { minHeight: 44, alignItems: "center", justifyContent: "center" },
  composerGrabber: { width: 88, height: 4, borderRadius: mobileRadius.control },
  composerTools: { minHeight: 44, flexDirection: "row", alignItems: "center", gap: 8, paddingBottom: 6 },
  voiceControls: { flexDirection: "row", alignItems: "center", gap: 8 },
  voiceButton: { minWidth: 72, minHeight: 44, borderWidth: 1, borderRadius: mobileRadius.control, paddingHorizontal: 13,
    flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 7 },
  voiceDot: { width: 8, height: 8, borderRadius: mobileRadius.pip },
  voiceLabel: { fontSize: 14, lineHeight: 18, fontWeight: "700", fontVariant: ["tabular-nums"] },
  mentionChips: { alignItems: "center", gap: 6, paddingRight: 8 },
  mentionChip: { minHeight: 44, maxWidth: 220, borderWidth: 1, borderRadius: mobileRadius.control, paddingHorizontal: 12, justifyContent: "center" },
  mentionChipText: { fontSize: 13, lineHeight: 18, fontWeight: "700" },
  attachmentTray: { flexDirection: "row", flexWrap: "wrap", gap: 8, paddingBottom: 8 },
  attachmentChip: { minHeight: 54, minWidth: 190, maxWidth: "100%", flexGrow: 1, flexBasis: 220,
    borderWidth: 1, borderRadius: mobileRadius.control, paddingLeft: 12, paddingRight: 6, paddingVertical: 7,
    flexDirection: "row", alignItems: "center", gap: 8 },
  attachmentName: { fontSize: 13, lineHeight: 18, fontWeight: "700" },
  attachmentPreview: { minWidth: 68, minHeight: 44, alignItems: "center", justifyContent: "center", paddingHorizontal: 8 },
  attachmentPreviewText: { fontSize: 13, lineHeight: 18, fontWeight: "700" },
  attachmentRemove: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  attachmentRemoveText: { fontSize: 24, lineHeight: 26, fontWeight: "500" },
  composerRow: { flexDirection: "row", alignItems: "flex-end", gap: 10 },
  composerInput: { flex: 1, minHeight: 44, fontSize: 16, lineHeight: 22, paddingVertical: 8 },
  sheetRoot: { flex: 1, justifyContent: "flex-end" },
  optionSheet: { borderTopWidth: 1, borderTopLeftRadius: mobileRadius.sheet, borderTopRightRadius: mobileRadius.sheet, padding: 18, gap: 4 },
  homeDisplayOption: { minHeight: 44, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10, borderRadius: mobileRadius.control },
  dialogRoot: { flex: 1, justifyContent: "center", padding: 24, backgroundColor: "rgba(0,0,0,0.38)" },
  renameDialog: { borderWidth: 1, borderRadius: mobileRadius.panel, padding: 20, gap: 16 },
  taskDrawer: { flex: 1, paddingHorizontal: 14, paddingBottom: 12, gap: 10 },
  drawerList: { paddingHorizontal: 2, paddingBottom: 12, flexGrow: 1 },
  drawerTaskRow: { minHeight: 62, borderWidth: 1, borderRadius: mobileRadius.panel, paddingHorizontal: 12, paddingVertical: 10, gap: 2, marginBottom: 7 },
  drawerEmpty: { padding: 20, textAlign: "center" },
  drawerHome: { minHeight: 50, borderTopWidth: 1, alignItems: "center", justifyContent: "center" },
  filesList: { paddingHorizontal: 16, paddingBottom: 36, gap: 8, flexGrow: 1 },
  fileActionRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  fileRowMain: { flex: 1, minWidth: 0 },
  fileRow: { borderWidth: 1, borderRadius: mobileRadius.panel, minHeight: 68, paddingHorizontal: 14, paddingVertical: 10,
    flexDirection: "row", alignItems: "center", gap: 10 },
  fileGlyph: { width: 22, textAlign: "center", fontSize: 18 },
  previewHeader: { flexDirection: "column", alignItems: "stretch", paddingHorizontal: 16, paddingTop: 16, paddingBottom: 8, gap: 8 },
  previewIdentity: { flexDirection: "row", alignItems: "center", gap: 10 },
  previewActions: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", justifyContent: "flex-end", gap: 8 },
  previewTitle: { fontSize: 17, fontWeight: "700" },
  previewDetails: { maxHeight: 132 },
  previewDisclosure: { justifyContent: "center", minHeight: 44, minWidth: 44 },
  previewMetadata: { marginHorizontal: 16, marginBottom: 8, borderWidth: 1, borderRadius: mobileRadius.panel, padding: 12, gap: 3 },
  previewMessage: { flex: 1, alignItems: "center", justifyContent: "center", gap: 10, padding: 28 },
  imagePreviewContainer: { flexGrow: 1, alignItems: "center", justifyContent: "center", gap: 12, padding: 16 },
  imagePreview: { width: "100%", minHeight: 320, flex: 1 },
  mediaPreviewContainer: { flex: 1, minHeight: 280, paddingHorizontal: 12, paddingBottom: 12 },
  audioPreviewContainer: { flexGrow: 1, minHeight: 280, gap: 12, paddingHorizontal: 12, paddingBottom: 12 },
  mediaPreview: { flex: 1, minHeight: 240, overflow: "hidden", borderRadius: mobileRadius.panel },
  pdfPreviewContainer: { flex: 1, minHeight: 320, paddingHorizontal: 12, paddingBottom: 12 },
  pdfPreview: { flex: 1, minHeight: 280, overflow: "hidden", borderRadius: mobileRadius.panel },
  modelPreviewContainer: { flex: 1, minHeight: 320, paddingHorizontal: 12, paddingBottom: 12 },
  modelPreview: { flex: 1, minHeight: 280, overflow: "hidden", borderRadius: mobileRadius.panel },
  textPreviewContainer: { paddingHorizontal: 16, paddingBottom: 36 },
  textPreview: { fontSize: 13, lineHeight: 20, fontFamily: Platform.select({ ios: "Menlo", android: "monospace" }) }
});
