import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { createRequire } from "node:module";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

import { Code } from "@connectrpc/connect";
import { capabilityNames, decodeModelSpeed, DeviceKind, MobilePushProvider, OperationState, partnerGroupMessages, RunState, sessionHandoffDetails } from "@joko/contracts";
import { formatTrustedNodeInvitation } from "@joko/connection-transport/trust";
import type { AdapterContext, PromptInput, SessionTree, SessionTreeNode } from "@joko/core";
import { AdbCliAdapter, BoundedAndroidCommandRunner, parseAndroidUiNodes, type AndroidUiNode } from "@joko/tool-android";
import { afterEach, expect, it, vi } from "vitest";

import { OrchestratorE2eFixture, waitFor, type PairedClient } from "./fixture.js";
import { firstNativePairedDraft, nativeMobileDraftFixture, nativePairedRouteEdit, pairedProjectLinkLabel, pairedTaskLinkLabel, secondNativePairedDraft } from "./native-mobile-draft-fixture.js";
import { provisionOfflineTaskRead } from "./native-mobile-inbox-fixture.js";
import { mobileLoginQrWindow, provisionMobileVerification } from "./native-mobile-input-handoff-fixture.js";
import { nativeHandoffPriorInput, nativeHandoffProfiles, nativeHandoffReceiverId, nativeHandoffReply, nativeHandoffTaskTitle, NativeMobileHandoffReceiver, provisionNativeHandoff } from "./native-mobile-handoff-fixture.js";
import { observeNativeGroupPhoto, provisionNativeGroupPhotos } from "./native-mobile-group-photo-fixture.js";
import { provisionNativeGroupHtml } from "./native-mobile-group-html-fixture.js";
import { mobileImportCodexAnswer, mobileImportCodexKey, mobileImportCodexTitle, mobileImportPiTitle, nativeMobileImportFixture } from "./native-mobile-import-fixture.js";
import { mobileFavoriteModel as favoriteModel, NativeMobileModelAdapter, nativeMobileModelProfile, provisionMobileModelFavorites } from "./native-mobile-model-fixture.js";
import { nativeWorkspacePdf } from "./native-mobile-pdf-fixture.js";
import { provisionWorkspaceGuide } from "./native-mobile-workspace-html-fixture.js";
import { nativeWallpaperPrompt, nativeWallpaperReply } from "./native-mobile-wallpaper-fixture.js";
import { assertMobileUsageComparison, diagnosticsPrompt, diagnosticsPurpose, interruptMobileCatalog, provisionMobileComputer } from "./native-mobile-computer-fixture.js";
import { provisionNativeMobileDeviceTerminal } from "./native-mobile-device-terminal-fixture.js";
import { confirmDeviceTerminal, protectedPdfControl, readDeviceTerminal } from "./android-terminal-reader.js";
import { checkMobileHome, groupChoiceFrame, normalizeNativeXmlAttributes, notificationListenerControl, parseAndroidHierarchy, readMobileWindow, visibleGroupChoice, visiblePairingRequest, visibleWorktreeText } from "./android-window.js";
import { qrChooserAction } from "./android-qr-chooser.js";
import { createSessionMutation, pauseQueueMutation, queueRunIdFrom, resumeQueueMutation, sendInputMutation, sessionIdFrom, submit } from "./operations.js";

const evidenceSteps = {
  "validate-emulator": { action: "validation", assertions: ["owned-avd-name", "emulator-property", "boot-completed"] },
  "validate-apk": { action: "validation", assertions: ["android-manifest", "clean-manifest-source", "application-package", "apk-manifest-sha256"] },
  "install-apk": { action: "installation", assertions: ["fresh-application-data", "installed-apk-sha256"] },
  "prepare-fixture": { action: "fixture-setup", assertions: ["local-orchestrator-ready", "fixture-task-created", "port-reverse-ready"] },
  "pair-application": { action: "pairing", assertions: ["application-started", "trusted-endpoint-public-key-entered", "pairing-request-issued"] },
  "android-background-notification": { action: "notification", assertions: ["fresh-opt-in", "ongoing-service", "background-task-receipt",
    "exact-notification-id", "original-task-click", "notification-shade-stop", "off-after-process-restart",
    "new-listener-on-explicit-auto-without-fcm", "connection-stopped-and-unregistered"] },
  "open-device-terminal": { action: "device-terminal", assertions: ["original-desktop-device", "native-input", "exact-native-pty-output", "close-returns-to-original-device"] },
  "open-task-header": { action: "navigation", assertions: ["task-title-visible", "title-between-header-controls", "header-actions-within-viewport", "file-attachment-control-enabled", "adb-window-and-activity-focus"] },
  "task-actions-menu": { action: "menu", assertions: ["complete-task-actions", "actions-within-viewport"] },
  "send-native-input": { action: "text-entry", assertions: ["one-completed-run", "exact-fixture-dispatch", "one-active-mobile-connection", "persisted-timeline", "owner-generation-consistent"] },
  "receive-consecutive-paired-drafts": { action: "draft-sync", assertions: ["first-revision-visible", "second-revision-visible-on-original-task", "route-references-survive-native-edit", "no-extra-run"] },
  "tap-conversation-share-row": { action: "gesture", assertions: ["select-from-message-menu", "body-tap-deselects", "body-tap-reselects", "cancel-restores-task"] },
  "quote-selected-message-text": { action: "gesture", assertions: ["system-selection-menu-action", "exact-user-and-assistant-text-in-draft", "no-dispatch-from-quoting"] },
  "open-image-gallery": { action: "resource-navigation", assertions: ["gallery-visible", "image-decoded", "gallery-retained-across-observations"] },
  "toggle-image-chrome": { action: "gesture", assertions: ["one-to-one-tap-hides-controls", "same-image-remains-visible", "second-tap-restores-controls"] },
  "zoom-image-gallery": { action: "gesture", assertions: ["double-tap-zoom", "zoomed-tap-keeps-gallery-open"] },
  "short-image-drag": { action: "gesture", assertions: ["zoom-reset", "short-drag-keeps-gallery-open", "restored-canvas-accepts-both-taps"] },
  "vertical-dismiss-image": { action: "gesture", assertions: ["gesture-canvas-sized", "vertical-dismiss-restores-task"] },
  "close-image-gallery": { action: "resource-navigation", assertions: ["reopened-image-decoded", "close-restores-task"] },
  "system-back-from-image-gallery": { action: "navigation", assertions: ["reopened-image-decoded", "system-back-restores-same-task"] },
  "open-canonical-file": { action: "resource-navigation", assertions: ["canonical-file-contents", "canonical-line-focus"] },
  "copy-file-source": { action: "clipboard", assertions: ["copy-source-completed"] },
  "force-stop-and-reconnect": { action: "lifecycle", assertions: ["application-process-stopped", "application-restarted", "restored-task-title", "persisted-task-input"] },
  "restore-and-return-paired-draft": { action: "draft-sync", assertions: ["revision-committed-while-stopped", "original-editor-reopened", "remote-clear-visible", "native-edit-committed", "no-extra-run"] },
  "restore-canonical-file": { action: "lifecycle", assertions: ["restored-file-contents", "restored-line-focus", "no-duplicate-dispatch", "one-persisted-run", "one-mobile-connection", "no-application-crash", "run-succeeded"] },
  "system-back-from-files": { action: "navigation", assertions: ["opened-task-files-root", "system-back-restores-same-task"] },
  "check-private-input": { action: "input-handoff", assertions: ["original-task-private-request", "current-private-qr-without-plaintext-or-export", "check-keeps-request-open", "cancellation-confirmed", "no-extra-run"] },
  "share-login-qr": { action: "input-handoff", assertions: ["ordinary-qr-only", "owned-android-chooser",
    "delayed-read-only-jpeg-grant", "original-qr-sha256", "original-request-without-input-or-new-run"] },
  "zoom-workspace-diagram": { action: "gesture", assertions: ["rendered-original-mermaid", "two-finger-native-pinch", "larger-painted-node", "source-and-fresh-render"] },
  "browse-workspace-html": { action: "resource-navigation", assertions: ["canonical-html-link", "child-document-fragment", "back-and-forward", "document-reload"] },
  "open-isolated-html-website": { action: "native-address", assertions: ["native-address-entry", "website-request-received", "website-rendered", "no-node-credentials", "return-to-file-history"] },
  "choose-task-model-favorite": { action: "model-picker", assertions: ["matching-provider-only", "two-effort-and-speed-labels", "explicit-model-receipt", "no-extra-run"] },
  "inspect-new-task-model-favorites": { action: "model-picker", assertions: ["original-project-selected", "matching-provider-only", "two-effort-and-speed-labels", "no-new-session"] },
  "confirm-cross-project-import": { action: "external-import", assertions: ["source-filters", "two-projects-selected", "no-adoption-before-confirmation", "running-batch-visible"] },
  "open-imported-history": { action: "external-import", assertions: ["two-ready-tasks", "original-projects-and-source-bytes", "exact-codex-task-opened", "no-extra-runs"] },
  "restore-accepted-input": { action: "lifecycle", assertions: ["original-queue-and-operation", "persisted-input-after-earlier-answer-before-and-after-reopen", "no-dispatch-while-paused"] },
  "settle-restored-input": { action: "lifecycle", assertions: ["original-run-completed", "single-canonical-input-before-reply", "no-duplicate-send-after-reopen"] },
  "leave-automation-draft": { action: "automation", assertions: ["clean-back-without-alert", "dirty-system-back-alert", "keep-original-template",
    "swipe-header-discard", "new-editor-clean", "unchanged-schedule-catalog"] },
  "read-over-imported-wallpaper": { action: "appearance", assertions: ["system-photo-picker", "five-built-in-scenes", "ember-static-animated-static-off",
    "ember-moves-on-both-margins", "motion-preference-restored",
    "return-to-original-import-without-reselecting", "light-and-dark-visibility-0-12-90", "blur-removes-photo-detail-and-restores-it",
    "original-image-restored-after-zero", "four-rendered-markdown-text-contrasts"] },
  "open-original-runtime-handoff": { action: "handoff", assertions: ["one-dispatch-with-original-context", "original-timeline-metrics", "exact-consumed-preview", "collapse-original-preview"] },
  "restore-offline-task-creation": { action: "lifecycle", assertions: ["original-project-and-input", "no-task-created-during-disconnect", "queued-entry-after-process-restart", "one-create-and-first-input-on-original-pairing",
    "offline-read-swipe-survives-restart", "only-the-original-trigger-read", "no-pin-completion-or-new-run"] },
  "unlock-protected-workspace-pdf": { action: "resource-navigation", assertions: ["original-task-file", "secure-password-field", "wrong-password-rejected", "exact-original-page-text", "file-name-above-actions"] },
  "share-protected-workspace-pdf": { action: "system-share", assertions: ["original-file-in-android-chooser", "cancel-returns-to-original-task", "no-extra-run"] },
  "reopen-revised-workspace-pdf": { action: "resource-navigation", assertions: ["same-path-distinct-bytes", "new-page-text", "old-page-absent", "original-task-no-extra-run"] },
  "update-local-group-photo": { action: "group-photo", assertions: ["original-paired-group", "system-image-picker-and-crop", "original-avatar-bytes-and-reset"] },
  "update-network-group-photo": { action: "group-photo", assertions: ["original-network-room", "system-image-picker-and-crop", "original-avatar-bytes-and-reset", "single-use-invitation-copy-and-revocation", "system-back-through-original-room-and-directory", "no-extra-run"] },
  "read-group-html": { action: "group-attachment", assertions: ["original-paired-group-and-blobs", "inert-inline-and-paged-tails",
    "source-toggle", "pasted-inline-source-sha256", "background-dismissal-and-reopen", "no-pixel-requests", "no-extra-run"] },
  "pair-another-computer": { action: "pairing", assertions: ["distinct-node-key", "second-computer-task"] },
  "read-computer-usage": { action: "usage", assertions: ["both-original-origins", "all-computers", "exact-single-computer-ledger", "automatic-weekly-source", "two-computer-widget-consent"] },
  "browse-computer-extensions": { action: "extensions", assertions: ["both-computers", "original-source", "installed-package-details",
    "interrupted-first-catalog", "other-package-available", "saved-nodes-return", "fresh-original-catalog",
    "filter-available-by-computer", "unchanged-uninstalled-source", "return-to-original-installation"] },
  "consent-to-task-diagnostics": { action: "diagnostics", assertions: ["original-phone-viewing-task", "one-text-only-prompt",
    "original-pi-turn-completed", "original-tool-purpose", "automatic-stop-selected",
    "recording-does-not-send", "current-recording-range", "journal-size-estimate", "one-verified-original-phone-journal"] },
  "view-plugin-screen": { action: "plugin-screen", assertions: ["original-phone-and-task", "exclusive-read-only-view",
    "native-60-fps-hd-selection", "avc-key-and-button-delta", "touch-recovers-rotated-key", "released-original-screen", "no-extra-run"] },
  "play-plugin-shortcut": { action: "plugin-shortcut", assertions: ["installed-card-and-header", "localized-guide",
    "script-from-original-snapshot", "touch-changes-state", "minimize-resume-preserves-document", "original-card-and-task-no-extra-run"] },
  "toggle-group-favorite": { action: "model-picker", assertions: ["original-paired-pi-project", "long-press-cancel-no-write",
    "one-favorite-write-per-toggle", "group-in-model-favorites", "unchanged-group-and-specific-model", "original-connection-and-no-extra-run"] },
  "restore-worker-choices": { action: "collaboration", assertions: ["original-paired-pi-project", "reviewer-in-configured-draft",
    "fresh-role-after-removal", "explicit-ask-and-original-group-remembered", "unchanged-pairing-goals-tasks-and-runs"] },
  "check-project-branches": { action: "worktree", assertions: ["original-paired-pi-project", "switch-and-undo-exact-commits",
    "immediate-default-in-subdirectory", "changed-on-demand-default-at-root", "explicit-repository-override-in-subdirectory",
    "on-demand-and-immediate", "legible-on-demand-explanation-over-wallpaper", "saved-and-cleared-source-on-original-node",
    "one-commit-behind-before-explicit-sync", "one-paired-sync-receipt", "legible-branch-status-over-wallpaper",
    "topic-updated-main-unchanged", "no-new-worktree-task-or-run"] },
  "read-task-checkout": { action: "files", assertions: ["original-paired-phone", "checkout-only-file-visible", "no-project-only-file",
    "same-name-checkout-content", "synced-topic-commit-and-readme", "original-task-return", "no-run-or-queue-item"] },
  "switch-automation-computers": { action: "automation", assertions: ["both-authenticated-list-owners", "original-template-on-both-computers",
    "selected-pairing-after-return", "no-save-or-extra-run-on-either-computer"] },
  "withdraw-account-invitation": { action: "account-sharing", assertions: ["original-account", "both-invitations-actionable-together",
    "only-selected-invitation-revoked", "remaining-invitation-refreshed", "retained-control-in-same-view", "change-confirmed", "no-extra-run"] },
  "read-account-member-note": { action: "account-sharing", assertions: ["original-member-and-generation", "retained-invitation",
    "private-note-original-name-and-home", "enabled-member-actions", "no-extra-run"] }
} as const;
type EvidenceStepName = keyof typeof evidenceSteps;
type EvidenceAction = "tap" | "text-entry" | "launch" | "double-tap" | "swipe" | "pinch" | "force-stop" | "install" | "system-back" | "system-home";
type WallpaperVisibility = 0 | 12 | 90;
type WallpaperTheme = "light" | "dark";
type WallpaperFrame = `wallpaper-${WallpaperTheme}-${WallpaperVisibility | "restored" | "blurred" | "sharp"}`;
type EvidenceScreenshot = "header" | "device-terminal" | "actions" | "timeline" | "gallery" | "gallery-zoomed" | "gallery-drag-reset" | "gallery-chrome-hidden"
  | "gallery-chrome-after-drag-hidden" | "gallery-chrome-error" | "gallery-chrome-after-drag-error"
  | "gallery-dismissed" | "gallery-system-back" | "resource-links" | "file-opened" | "file" | "restored"
  | "gallery-error" | "restored-error" | "file-error" | "resource-candidate" | "resource-error"
  | "connection-add" | "connection-error" | "connection-identity-error" | "actions-scrolled" | "actions-menu-error" | "share-selection" | "share-selection-error"
  | "native-user-quote-menu" | "native-assistant-quote-menu"
  | "private-input" | "paired-draft-reopened" | "paired-draft-reopen-error" | "paired-draft-after-scroll-error"
  | "login-qr-chooser" | "login-qr-received" | "login-qr-error"
  | "native-user-message-quote" | "native-assistant-message-quote" | "native-message-quote-error" | "html-guide" | "html-website"
  | "html-guide-link" | "html-guide-chapter" | "html-guide-back" | "html-guide-forward" | "task-model-favorites" | "new-task-model-favorites"
  | "diagram-original" | "diagram-zoomed" | "diagram-source" | "diagram-restored"
  | "model-favorites-error"
  | "html-guide-returned" | "html-guide-refresh-error" | "html-website-address-error" | "html-website-render-error" | "html-website-copied"
  | "html-large-link" | "html-large-chapter" | "html-large-back"
  | "cross-project-import-progress" | "cross-project-import-result" | "cross-project-import-error" | "recovery-anchor-error" | "persisted-accepted-input" | "recovered-accepted-input" | "recovered-canonical-input"
  | "persisted-accepted-input-error" | "recovered-accepted-input-error" | "original-runtime-handoff"
  | "android-background-notification" | "android-background-stop" | "android-background-reopened" | "android-background-error"
  | "settled-input-error" | "group-settings-error" | "pdf-task-list-error" | "device-terminal-error" | "saved-node-error"
  | "automation-keep" | "automation-discard" | "leave-automation-draft-error"
  | "handoff-surface-error" | "handoff-expanded-error" | "wallpaper-surface-error" | "wallpaper-ember" | "wallpaper-animated" | "offline-creation-error"
  | "wallpaper-motion-start" | "wallpaper-motion-later" | "wallpaper-still-again"
  | "offline-read-queued" | "offline-read-reopened"
  | "offline-creation-queued" | "offline-creation-reopened" | "offline-creation-original-input"
  | "protected-pdf-entry-error" | "protected-pdf-rejected-password" | "protected-pdf-open" | "protected-pdf-details" | "protected-pdf-system-share" | "reopened-workspace-pdf"
  | "local-group-photo" | "network-group-photo" | "usage-all" | "usage-source" | "usage-automatic" | "usage-widget-sources" | "extensions-all" | "extension-source"
  | "extensions-unavailable" | "extensions-restored" | "extensions-market"
  | "group-html-inline" | "group-html-pasted" | "group-html-paged" | "group-html-source" | "group-html-rendered" | "group-html-reopened" | "read-group-html-error"
  | "diagnostics-recording" | "diagnostics-shared" | "account-invitations" | "account-withdrawn" | "account-member-note" | "read-account-member-note-error"
  | "plugin-screen-preview" | "plugin-screen-key" | "plugin-screen-delta" | "plugin-screen-rotated" | "view-plugin-screen-error"
  | "shortcut-guide" | "shortcut-blue" | "shortcut-gold" | "shortcut-minimized" | "shortcut-restored" | "shortcut-row-restored" | "play-plugin-shortcut-error"
  | "group-favorite-menu" | "group-favorite-saved" | "group-favorite-filter" | "group-favorite-removed" | "toggle-group-favorite-error"
  | "worker-configured" | "worker-remembered" | "restore-worker-choices-error"
  | "checkout-tree" | "checkout-notes" | "read-task-checkout-error"
  | "branch-switched" | "branch-restored" | "branch-child-default" | "branch-root-default" | "branch-child-override"
  | "branch-on-demand" | "branch-source" | "branch-synced" | "check-project-branches-error"
  | "automation-original" | "automation-returned" | "switch-automation-computers-error"
  | "browse-computer-extensions-error" | "consent-to-task-diagnostics-error" | "withdraw-account-invitation-error" | WallpaperFrame;
type EvidenceResult = "running" | "passed" | "failed";
type EvidenceStep = {
  name: EvidenceStepName;
  action: string;
  startedAfterMs: number;
  elapsedMs: number;
  result: EvidenceResult;
  assertions: { name: string; passed: true }[];
  actions: { type: EvidenceAction; startedAfterMs: number; elapsedMs: number; result: EvidenceResult }[];
  screenshots: { file: string; sha256: string; capturedAfterMs: number }[];
  hierarchy?: { reads: number; elapsedMs: number };
};
type AndroidEvidence = {
  schemaVersion: 1;
  platform: "android";
  transport?: 'https' | 'webrtc' | 'http-connect';
  deviceTerminal?: Array<{ method: string; afterMs: number; status?: number }>;
  httpConnect?: { beforePairing: number; afterPairing?: number; beforeRestart?: number; afterRestore?: number; directPortReversed: false };
  scope: "native-pairing-input-canonical-resources-and-process-reopen";
  backend: "local-instrumented-orchestrator-fixture";
  result: EvidenceResult;
  scenarioResult: EvidenceResult;
  cleanupResult: EvidenceResult;
  elapsedMs: number;
  adbFailures?: Array<{
    readonly step: EvidenceStepName | "setup" | "cleanup";
    readonly command: string;
    readonly afterMs: number;
    readonly elapsedMs: number;
    readonly exitCode?: number;
    readonly signal?: string;
    readonly deviceUnavailable: boolean;
  }>;
  fixtureReadiness?: Partial<Record<"workspace-directory" | "workspace-index" | "session-artifacts", {
    passed: boolean; count?: number;
  }>>;
  target?: { serial: string; avd: string };
  artifact?: {
    kind: "apk"; package: string; sha256: string; manifestSha256: string;
    source: { commit: string; tree: "clean"; productionGate: "passed" | "bypassed" | "unavailable" };
    installedSha256?: string;
  };
  wallpaperMotion?: { passed: boolean; frames: { width: number; height: number; left: number | null; right: number | null }[] };
  website?: { addressEntered: boolean; copiedAddressVerified: boolean; requestCount: number; requestsWithCredentials: number };
  groupHtml?: { files: Array<{ name: string; size: number; sha256Hex: string }>; pixelRequests: number; sameProcess: boolean; pastedSourceSha256?: string };
  workspacePdf?: { name: string; originalSha256: string; revisedSha256: string };
  appWindow?: { matchedHome: true; reads: number; elapsedMs: number };
  terminalReader?: { sha256: string; installedSha256: string; exactRow: boolean };
  steps: EvidenceStep[];
};

const serial = process.env.JOKO_ANDROID_TEST_SERIAL?.trim();
const avd = process.env.JOKO_ANDROID_TEST_AVD?.trim();
const adbExecutable = process.env.JOKO_ANDROID_ADB?.trim();
const apkPath = process.env.JOKO_ANDROID_TEST_APK?.trim();
const terminalReader = process.env.JOKO_ANDROID_TERMINAL_READER?.trim();
const readerPackage = "app.joko.test.terminalreader";
let readerInstalled = false;
const connectionTransport = process.env.JOKO_ANDROID_CONNECTION_TRANSPORT ?? 'https';
const nativeIt = serial && avd && adbExecutable && apkPath ? it : it.skip;
const packageName = "app.joko.mobile";
const prompt = "Show the workspace resources";
const taskName = "Android resource task";
const protectedPdfName = "protected-reading.pdf";
const answer = "![Workspace image](images/pixel.png)\n\n`README.md:2:4`";
const plainAnswer = "Read this plain assistant response";

const recoverySeed = "Read the earlier answer before sending";
const recoveryPreviousReply = "This is the earlier visible reply";
const recoveryInput = "Keep this accepted message in place";
const recoveryReply = "One reply to the recovered message";

class AndroidResourceAdapter extends NativeMobileModelAdapter {
  readonly #trees = new Map<string, SessionTree>();

  override async send(input: PromptInput, context: AdapterContext): Promise<void> {
    this.sendCalls.push(input);
    const userId = "resource-user-" + this.sendCalls.length;
    const plainAnswerId = "resource-plain-answer-" + this.sendCalls.length;
    const recovering = input.text === recoverySeed || input.text === recoveryInput;
    const previousTree = recovering ? this.#trees.get(context.sessionId) : undefined;
    const parentEntryId = previousTree?.leafId;
    await context.emit({ type: "message_complete", role: "user", blocks: [{ kind: "text", text: input.text }],
      nativeHistory: { identity: { entryId: userId, ...(parentEntryId === undefined ? {} : { parentEntryId }) } } });
    if (input.text === nativeWallpaperPrompt || input.text === nativeHandoffPriorInput) {
      const text = input.text === nativeWallpaperPrompt ? nativeWallpaperReply : "The obsidian hinge is recorded.";
      await context.emit({ type: "message_complete", role: "assistant", blocks: [{ kind: "text", text }] });
      await context.emit({ type: "done", outcome: "completed" });
      return;
    }
    if (recovering) {
      const reply = input.text === recoverySeed ? recoveryPreviousReply : recoveryReply;
      const entry: SessionTreeNode = { entryId: userId, parentId: parentEntryId, kind: "message", role: "user", label: input.text, timestamp: Date.now(),
        children: [{ entryId: plainAnswerId, parentId: userId, kind: "message", role: "assistant", label: reply, timestamp: Date.now(), children: [] }] };
      const roots = previousTree && parentEntryId ? appendAndroidNativeEntry(previousTree.roots, parentEntryId, entry) : [entry];
      this.#trees.set(context.sessionId, { roots, leafId: plainAnswerId });
      await context.emit({ type: "message_complete", role: "assistant",
        blocks: [{ kind: "text", text: reply }],
        nativeHistory: { identity: { entryId: plainAnswerId, parentEntryId: userId } } });
      await context.emit({ type: "done", outcome: "completed" });
      return;
    }
    const answerId = "resource-answer-" + this.sendCalls.length;
    await context.emit({ type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: plainAnswer }],
      nativeHistory: { identity: { entryId: plainAnswerId, parentEntryId: userId } } });
    await context.emit({ type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: answer }],
      nativeHistory: { identity: { entryId: answerId, parentEntryId: plainAnswerId } } });
    this.#trees.set(context.sessionId, { roots: [{ entryId: userId, kind: "message", role: "user", label: input.text,
      timestamp: 1, children: [{ entryId: plainAnswerId, parentId: userId, kind: "message", role: "assistant",
        label: plainAnswer, timestamp: 2, children: [{ entryId: answerId, parentId: plainAnswerId, kind: "message",
          role: "assistant", label: "Workspace resources", timestamp: 3, children: [] }] }] }], leafId: answerId });
    await context.emit({ type: "done", outcome: "completed" });
  }

  override async getTree(context: AdapterContext): Promise<SessionTree> {
    return this.#trees.get(context.sessionId) ?? super.getTree(context);
  }
}

function appendAndroidNativeEntry(nodes: readonly SessionTreeNode[], parentId: string, entry: SessionTreeNode): readonly SessionTreeNode[] {
  return nodes.map(node => ({ ...node, children: node.entryId === parentId
    ? [...node.children, entry] : appendAndroidNativeEntry(node.children, parentId, entry) }));
}

let fixture: OrchestratorE2eFixture | undefined;
let ownedAvd = false;
let reversedPort: string | undefined;
let evidence: AndroidEvidence | undefined;
let evidenceStarted = 0;
let activeStep: EvidenceStep | undefined;

afterEach(async () => {
  let cleanupPassed = false;
  try {
    try {
      if (ownedAvd) {
        const cleanupFailures: unknown[] = [];
        try { await adb("shell", "am", "force-stop", packageName); } catch (error) { cleanupFailures.push(error); }
        try { expect((await adb("shell", "pm", "clear", packageName)).trim()).toBe("Success"); } catch (error) { cleanupFailures.push(error); }
        try { if (reversedPort !== undefined) await adb("reverse", "--remove", reversedPort); } catch (error) { cleanupFailures.push(error); }
        try {
          if (readerInstalled) expect((await adb("uninstall", readerPackage)).trim()).toBe("Success");
          readerInstalled = false;
        } catch (error) { cleanupFailures.push(error); }
        if (cleanupFailures.length > 0) throw new AggregateError(cleanupFailures, "The owned Android fixture did not finish cleaning up.");
      }
    } finally {
      ownedAvd = false;
      reversedPort = undefined;
      await fixture?.close();
      fixture = undefined;
    }
    cleanupPassed = true;
  } finally {
    if (evidence !== undefined) {
      evidence.cleanupResult = cleanupPassed ? "passed" : "failed";
      evidence.result = cleanupPassed && evidence.scenarioResult === "passed" ? "passed" : "failed";
      await persistEvidence();
      evidence = undefined;
      activeStep = undefined;
    }
  }
}, 90_000);

nativeIt("pairs with a trusted node key, sends through native rich input, opens canonical resources, and resumes without resending", {
  // The first 52 steps took 34m35s on the isolated API 36 runner. Include
  // the five remaining paired-computer flows without changing any action deadline.
  timeout: 45 * 60_000
}, async () => {
  if (!serial || !/^emulator-\d+$/u.test(serial) || !avd?.startsWith("joko-")
    || !adbExecutable || !isAbsolute(adbExecutable) || !apkPath || !isAbsolute(apkPath)) {
    throw new Error("Native Android evidence requires an explicit isolated Joko AVD and absolute tool/artifact paths.");
  }
  evidenceStarted = performance.now();
  if (!['https', 'webrtc', 'http-connect'].includes(connectionTransport)) throw new Error('Select an explicit supported Android connection transport.');
  evidence = { schemaVersion: 1, platform: "android", scope: "native-pairing-input-canonical-resources-and-process-reopen",
    backend: "local-instrumented-orchestrator-fixture", result: "running", scenarioResult: "running",
    cleanupResult: "running", elapsedMs: 0, steps: [], transport: connectionTransport as AndroidEvidence['transport'] };
  await persistEvidence();
  try {
    await runNativeScenario();
    evidence.scenarioResult = "passed";
  } catch (error) {
    evidence.scenarioResult = "failed";
    if (activeStep?.name === "open-device-terminal") await screenshot("device-terminal-error").catch(() => undefined);
    failActiveStep();
    throw error;
  } finally { await persistEvidence(); }
});

async function runNativeScenario(): Promise<void> {
  await beginStep("validate-emulator");
  const actualAvd = (await adb("emu", "avd", "name")).split(/\r?\n/u)[0]?.trim();
  expect(actualAvd).toBe(avd);
  expect((await adb("shell", "getprop", "ro.kernel.qemu")).trim()).toBe("1");
  expect((await adb("shell", "getprop", "sys.boot_completed")).trim()).toBe("1");
  ownedAvd = true;
  evidence!.target = { serial: serial!, avd: actualAvd! };
  await completeStep();

  await beginStep("validate-apk");
  const apk = resolve(apkPath!);
  const manifestPath = join(dirname(apk), "joko-mobile-artifact.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
    platform: string; source: { commit: string; tree: string; productionGate?: string };
    application: { package: string }; artifacts: { kind: string; fileName: string; sha256: string }[];
  };
  expect(manifest.platform).toBe("android");
  expect(manifest.source.tree).toBe("clean");
  expect(manifest.application.package).toBe(packageName);
  const artifact = manifest.artifacts.find((entry) => entry.kind === "apk" && entry.fileName === basename(apk));
  if (artifact === undefined) throw new Error("The APK is absent from its native artifact manifest.");
  expect(await digest(apk)).toBe(artifact.sha256);
  evidence!.artifact = { kind: "apk", package: packageName, sha256: artifact.sha256,
    manifestSha256: await digest(manifestPath), source: {
      commit: /^[0-9a-f]{40}$/u.test(manifest.source.commit) ? manifest.source.commit : "unavailable",
      tree: "clean", productionGate: manifest.source.productionGate === "passed" || manifest.source.productionGate === "bypassed"
        ? manifest.source.productionGate : "unavailable"
    } };
  await completeStep();
  await beginStep("install-apk");
  const installedPackages = (await adb("shell", "pm", "list", "packages", packageName)).trim().split(/\r?\n/u);
  if (installedPackages.includes("package:" + packageName)) expect((await adb("uninstall", packageName)).trim()).toBe("Success");
  await interaction("install", () => adb("install", "-r", "--no-streaming", apk));
  expect((await adb("shell", "pm", "clear", packageName)).trim()).toBe("Success");
  const installedPath = (await adb("shell", "pm", "path", packageName)).trim().replace(/^package:/u, "");
  if (!/^\/data\/app\/[^\s]+\/base\.apk$/u.test(installedPath)) throw new Error("Unexpected installed Android artifact path.");
  const installedSha256 = (await adb("shell", "sha256sum", installedPath)).split(/\s/u)[0];
  expect(installedSha256).toBe(artifact.sha256);
  evidence!.artifact!.installedSha256 = installedSha256!;
  if (terminalReader) {
    expect(isAbsolute(terminalReader)).toBe(true);
    expect((await adb("shell", "pm", "list", "packages", readerPackage)).trim()).toBe("");
    const sha256 = await digest(terminalReader);
    await adb("install", "-t", "--no-streaming", terminalReader);
    readerInstalled = true;
    const readerPath = (await adb("shell", "pm", "path", readerPackage)).trim().replace(/^package:/u, "");
    if (!/^\/data\/app\/[^\s]+\/base\.apk$/u.test(readerPath)) throw new Error("Unexpected terminal reader path.");
    const installedSha256 = (await adb("shell", "sha256sum", readerPath)).split(/\s/u)[0]!;
    expect(installedSha256).toBe(sha256);
    evidence!.terminalReader = { sha256, installedSha256, exactRow: false };
  }
  await adb("logcat", "-c");
  await completeStep();

  await beginStep("prepare-fixture");
  const profile = nativeMobileModelProfile([
    { key: capabilityNames.inputFile, supported: true }, { key: capabilityNames.workspaceFiles, supported: true }
  ]);
  const externalImport = nativeMobileImportFixture();
  const terminalRequests: NonNullable<AndroidEvidence["deviceTerminal"]> = evidence!.deviceTerminal = [];
  const login = await mobileLoginQrWindow();
  fixture = await OrchestratorE2eFixture.start({ ...externalImport.fixtureOptions, profiles: nativeHandoffProfiles(profile),
    distinctBackendWorkspaceIds: true, partnerGroups: true, taskSharing: true, deviceTerminals: true, mobilePush: true, inputHandoff: login.source,
    observeDeviceTerminal(method, status) {
      if (terminalRequests.length < 128) terminalRequests.push({ method, afterMs: elapsed(), ...(status === undefined ? {} : { status }) });
    },
    createAdapter: entry => entry.id === nativeHandoffReceiverId ? new NativeMobileHandoffReceiver(entry) : new AndroidResourceAdapter(entry), collaborationGoals: true,
    webRtc: connectionTransport === 'webrtc', httpConnect: connectionTransport === 'http-connect' });
  const current = fixture;
  const nativeTerminal = await provisionNativeMobileDeviceTerminal(current);
  await mkdir(join(current.workspaceDirectory, "images"));
  await writeFile(join(current.workspaceDirectory, "images", "pixel.png"), Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"));
  await writeFile(join(current.workspaceDirectory, "README.md"), "first\nfocus line\nlast\n");
  await writeFile(join(current.workspaceDirectory, protectedPdfName),
    await readFile(new URL(`../../mobile/fixtures/${protectedPdfName}`, import.meta.url)));
  const guide = await provisionWorkspaceGuide(current.workspaceDirectory);
  await writeFile(join(current.workspaceDirectory, "html-guide", "zoom.mmd"),
    "flowchart LR\nA[Plan] --> B[Zoom] --> C[Plan]\nstyle B fill:#176bcc,stroke:#176bcc,color:#fff\n");
  await writeFile(join(current.workspaceDirectory, "html-guide", "index.html"),
    '<meta name="viewport" content="width=device-width"><a style="display:block;padding:20px;font-size:24px" href="./details.html#chapter">Open the guide</a>');
  await writeFile(join(current.workspaceDirectory, "html-guide", "details.html"),
    '<meta name="viewport" content="width=device-width"><h1 id="chapter">Workspace guide chapter</h1>');
  const manager = await current.pair("Android fixture manager", DeviceKind.WEB);
  const provider = MobilePushProvider.ANDROID_DIRECT;
  expect((await current.anonymous.connection.getMobilePushCapability({ provider })).capability).toMatchObject({ provider, supported: true });
  const sessionId = sessionIdFrom(await submit(manager.clients.operation, manager.connectionId,
    createSessionMutation({ backendId: profile.id, targetId: current.targetId(profile.id), displayName: taskName })));
  await provisionMobileModelFavorites(manager, profile.id);
  const { mobileNetwork } = await vi.importActual<{ mobileNetwork: {
    listWorkspaceDirectory(credential: { origin: string; authKey: string }, workspaceId: string, parent: string): Promise<{ entries: readonly unknown[] }>;
    listWorkspaceFileIndex(credential: { origin: string; authKey: string }, workspaceId: string): Promise<{ paths: readonly string[] }>;
    listSessionArtifacts(credential: { origin: string; authKey: string }, sessionId: string): Promise<{ artifacts: readonly unknown[] }>;
  } }>("../../mobile/src/network.js");
  const fixtureCredential = { origin: current.baseUrl, authKey: manager.authKey };
  const workspaceId = current.targetId(profile.id);
  for (const [phase, read] of [
    ["workspace-directory", async () => (await mobileNetwork.listWorkspaceDirectory(fixtureCredential, workspaceId, "")).entries.length],
    ["workspace-index", async () => (await mobileNetwork.listWorkspaceFileIndex(fixtureCredential, workspaceId)).paths.length],
    ["session-artifacts", async () => (await mobileNetwork.listSessionArtifacts(fixtureCredential, sessionId)).artifacts.length]
  ] as const) {
    let count: number;
    try { count = await read(); }
    catch {
      evidence!.fixtureReadiness = { ...evidence!.fixtureReadiness, [phase]: { passed: false } };
      await persistEvidence();
      console.info(JSON.stringify({ phase: `android-fixture-${phase}`, passed: false }));
      throw new Error(`The authenticated native fixture ${phase} read failed.`);
    }
    evidence!.fixtureReadiness = { ...evidence!.fixtureReadiness, [phase]: { passed: true, count } };
    await persistEvidence();
    console.info(JSON.stringify({ phase: `android-fixture-${phase}`, passed: true, count }));
  }
  const proxyTransport = current.httpConnectTransport;
  if (connectionTransport === 'http-connect' && proxyTransport === undefined) throw new Error('The native proxy fixture has no selected locator.');
  // CONNECT builds receive only the proxy port. The logical HTTP backend is
  // deliberately not reversed, so direct HTTPS/HTTP fallback cannot pass.
  reversedPort = "tcp:" + new URL(proxyTransport?.proxyOrigin ?? current.baseUrl).port;
  if (proxyTransport !== undefined) {
    expect(new URL(proxyTransport.proxyOrigin).port).not.toBe(new URL(current.baseUrl).port);
    evidence!.httpConnect = { beforePairing: current.httpConnectRequests, directPortReversed: false };
  }
  await adb("reverse", reversedPort, reversedPort);
  await completeStep();

  await beginStep("pair-application");
  let mobileChallengeId: string | undefined;
  const removeListener = current.application.connections.onPairingIssued((challenge) => { mobileChallengeId = challenge.id; });
  try {
    await launch();
    try {
      await tap("Add Joko node");
      // The tab click can return while accessibility still exposes Nearby.
      // Wait for the actual add page before searching its scrollable viewport.
      const connectionMethods = new AndroidScreen();
      await connectionMethods.wait(node => node.enabled && (node.text === "Connect to Joko" || node.contentDescription === "Connect to Joko"), "the connection method choices");
      await connectionMethods.tap("Manual configuration", true);
      await scrollToNode(node => node.enabled && (node.text === "Joko node address"
        || node.contentDescription === "Joko node address"), "the expanded manual node address");
      await waitForInitialNodeAddress(() => mobileChallengeId === undefined);
    } catch (error) {
      // This block precedes every address, pin and pairing action. Capture only
      // the same owned AVD while no pairing request has been issued.
      if (mobileChallengeId === undefined) await captureInitialConnectionFailure(() => mobileChallengeId === undefined).catch(() => undefined);
      throw error;
    }
    await screenshot("connection-add");
    await fill("Joko node address", current.baseUrl);
    const endpointPublicKey = current.application.linkspanIdentity!.publicKey;
    const invitation = proxyTransport === undefined ? endpointPublicKey : formatTrustedNodeInvitation({
      origin: current.baseUrl, endpointPublicKey, endpointTransport: proxyTransport
    });
    await fill("Trusted node invitation or public key", invitation, true, true);
    if (connectionTransport === 'webrtc') {
      await tap('WebRTC', true);
    }
    await tap("Check node identity", true);
    await tap("Request pairing", true);
    await waitFor(async () => mobileChallengeId, (value) => value !== undefined, "native pairing request");
    await fill("Pairing code", current.pairingCode(mobileChallengeId!), true);
    await tap("Pair this device", true);
  } catch (error) {
    if (connectionTransport !== 'https' && mobileChallengeId === undefined) {
      await captureTransportIdentityFailure(current, () => mobileChallengeId === undefined).catch(() => undefined);
    }
    throw error;
  } finally { removeListener(); }
  await completeStep();
  if (connectionTransport === 'webrtc') expect(current.webRtcSignalingRequests).toBeGreaterThan(2);
  if (evidence!.httpConnect !== undefined) {
    evidence!.httpConnect.afterPairing = current.httpConnectRequests;
    expect(current.httpConnectRequests).toBeGreaterThan(evidence!.httpConnect.beforePairing);
    await persistEvidence();
  }

  await beginStep("open-device-terminal");
  await tap("Open menu");
  await tap("Devices", true);
  await tap("Open device " + nativeTerminal.name);
  if (readerInstalled) {
    // Keep UiAutomation attached before Chromium creates the terminal WebView.
    // A one-shot hierarchy dump between these actions would displace the reader.
    const command = nativeTerminal.command;
    if (!/^cat \/[A-Za-z0-9._/-]+$/u.test(command)) throw new Error("Unexpected terminal fixture command.");
    expect(nativeTerminal.targetDeviceId).toMatch(/^[a-f0-9-]{36}$/u);
    const report = await readDeviceTerminal(onOutput => adbOutput(undefined,
      ["shell", "am", "instrument", "-w", "-r", "-e", "deviceId", nativeTerminal.targetDeviceId,
        "-e", "command", "'" + command + "'", readerPackage + "/.TerminalReader"],
      2 * 1024 * 1024, onOutput, 55_000), async (control, x, y) => {
      await interaction("tap", () => adb("shell", "input", "tap", x, y));
      if (control !== "input") return;
      await interaction("text-entry", () => adb("shell", "input", "text", "'" + command.replace(" ", "%s") + "'"));
      if (await androidKeyboardVisible()) await interaction("system-back", () => adb("shell", "input", "keyevent", "KEYCODE_BACK"));
    });
    confirmDeviceTerminal(report, nativeTerminal.output);
    evidence!.terminalReader!.exactRow = true;
  } else {
    await tap("Open terminal");
    await waitNode(item => item.className === "android.widget.EditText" && item.enabled && shows(item, "Terminal input"), "the native device terminal input");
    await fill("Terminal input", nativeTerminal.command);
    await waitNode(item => item.className === "android.widget.EditText" && shows(item, nativeTerminal.command), "the exact native terminal command");
    if (await androidKeyboardVisible()) await interaction("system-back", () => adb("shell", "input", "keyevent", "KEYCODE_BACK"));
    await tap("Send");
    await waitFor(async () => {
      const observed = await nodes();
      const labels = observed.flatMap(item => [item.text, item.contentDescription]);
      return {
        exact: observed.some(item => shows(item, nativeTerminal.output)),
        nodeCount: observed.length,
        webView: observed.some(item => item.className === "android.webkit.WebView"),
        editor: observed.some(item => item.className === "android.widget.EditText" && shows(item, "Terminal input")),
        embedded: labels.some(label => label?.includes(nativeTerminal.output)),
        padded: labels.some(label => label?.trim() === nativeTerminal.output)
      };
    }, result => result.exact, "the original device PTY output", 25_000);
  }
  await screenshot("device-terminal");
  await tap("Close terminal");
  await waitNode(item => shows(item, "Terminal ended."), "the confirmed device terminal close");
  for (const method of ["CreateDeviceTerminal", "WriteDeviceTerminal", "CloseDeviceTerminal"]) {
    expect(terminalRequests.filter(row => row.method === method).map(row => row.status), method).toEqual([undefined, 200]);
  }
  expect(terminalRequests.some(row => row.method === "WatchDeviceTerminal")).toBe(true);
  expect(terminalRequests.some(row => row.method === "ClaimDeviceTerminalView" && row.status === 200)).toBe(true);
  await tap("Back");
  const device = new AndroidScreen();
  await device.wait(item => item.clickable && shows(item, "Open terminal"), "the original Desktop detail after closing the terminal");
  await device.tap("Back to Devices");
  await tap("Back to Joko");
  await completeStep();

  await beginStep("open-task-header");
  await openFixtureTask();
  const screen = (await adb("shell", "wm", "size")).match(/(?:Physical|Override) size: (\d+)x(\d+)/gu)?.at(-1)
    ?.match(/(\d+)x(\d+)/u);
  if (!screen) throw new Error("The isolated native viewport was unavailable.");
  const screenWidth = Number(screen[1]);
  const headerLabels = ["Back to Tasks", "Remote Desktop", "Files", "Task actions"];
  const header = new AndroidScreen();
  const headerNodes = await waitFor(() => header.refresh(), (items) => items.some((node) => node.text === taskName)
    && headerLabels.every((label) => items.some((node) => node.contentDescription === label)), "visible native task header", 25_000);
  await screenshot("header");
  const title = headerNodes.find((node) => node.text === taskName)!;
  const headerControls = headerLabels.map((label) => headerNodes.find((node) => node.contentDescription === label)!);
  assertTaskHeaderBounds(title, headerControls, screenWidth);
  await header.wait((node) => node.contentDescription === "Attach" && node.enabled && node.clickable, "file attachment on the existing task");
  await verifyAndroidToolFocus();
  await completeStep();
  await beginStep("task-actions-menu");
  const taskActions = new AndroidScreen();
  await taskActions.wait((node) => node.contentDescription === "Files" && node.enabled && node.clickable,
    "authorized Files action in the original task header", 45_000);
  await taskActions.tap("Task actions");
  await inspectTaskActions(screenWidth);
  await tap("Cancel");
  await completeStep();
  await beginStep("send-native-input");
  await fill("Task message", prompt);
  await tap("Send");
  await waitFor(async () => current.application.store.listRuns({ sessionId }),
    (runs) => runs.length === 1 && runs[0]?.descriptor.state === "completed", "native task completion", 30_000);
  expect(current.adapter(profile.id).sendCalls.map((input) => input.text)).toEqual([prompt]);
  const mobileDevices = current.application.store.listDevices().filter((device) => device.kind === "mobile");
  expect(mobileDevices).toHaveLength(1);
  const mobileConnections = current.application.store.listConnections().filter((connection) => connection.deviceId === mobileDevices[0]!.id);
  expect(mobileConnections).toHaveLength(1);
  expect(mobileConnections[0]?.state).toBe("active");
  const history = await manager.clients.session.listSessionTimeline({ sessionId, limit: 120 });
  expect(history.events.some((event) => event.payload?.kind.case === "messageCompleted"
    && event.payload.kind.value.blocks.some((block) => block.content.case === "text" && block.content.value === answer))).toBe(true);
  const owner = (await manager.clients.event.getSnapshot({ scope: { kind: { case: "owner", value: {} } } })).snapshot!;
  const detail = (await manager.clients.event.getSnapshot({ scope: { kind: { case: "session",
    value: { sessionId, recentTimelineItems: 120 } } } })).snapshot!;
  expect(detail.generation).toBe(owner.generation);
  expect(detail.sessions[0]?.nativeBinding?.runtimeGeneration)
    .toBe(owner.sessions.find((session) => session.sessionId === sessionId)?.nativeBinding?.runtimeGeneration);
  expect(detail.timeline.some((event) => event.payload?.kind.case === "messageCompleted"
    && event.payload.kind.value.blocks.some((block) => block.content.case === "text" && block.content.value === answer))).toBe(true);

  await screenshot("timeline");
  await completeStep();

  const pairedDraft = nativeMobileDraftFixture(current, manager, sessionId);
  const offlineDraft = "Draft updated while Android was stopped";
  const waitForDraftText = async (text: string, coldStart = false) => {
    // Keep one accessibility connection until Chromium exposes the editable
    // descendant. A one-shot dump can return just the labelled WebView.
    if (!readerInstalled || !["", firstNativePairedDraft, secondNativePairedDraft, offlineDraft].includes(text)
      || !/^[a-zA-Z ]{0,64}$/u.test(text)) throw new Error("Missing the approved paired draft fixture.");
    const timeout = coldStart ? 45_000 : 25_000;
    const report = (await adbOutput(Date.now() + timeout, ["shell", "am", "instrument", "-w", "-r",
      "-e", "mode", "draft", "-e", "expected", `'${text || "-"}'`, "-e", "cold", String(coldStart),
      readerPackage + "/.TerminalReader"], 16_384, undefined, timeout)).toString("utf8");
    const editors = /^INSTRUMENTATION_RESULT: editors=(\d+)\r?$/mu.exec(report)?.[1];
    const title = /^INSTRUMENTATION_RESULT: originalTask=true\r?$/mu.test(report);
    if (!/^INSTRUMENTATION_CODE: -1\r?$/mu.test(report) || !title || editors !== "1"
      || !/^INSTRUMENTATION_RESULT: webView=true\r?$/mu.test(report)
      || !/^INSTRUMENTATION_RESULT: exactMatches=1\r?$/mu.test(report)) {
      throw new Error(`Missing the exact paired draft on the original task (title ${title}, editors ${editors ?? "unknown"}).`);
    }
  };
  await beginStep("receive-consecutive-paired-drafts");
  await waitForDraftText("");
  let pairedDraftRevision = await pairedDraft.waitForEmpty();
  pairedDraftRevision = await pairedDraft.write(pairedDraftRevision, firstNativePairedDraft);
  await waitForDraftText(firstNativePairedDraft);
  pairedDraftRevision = await pairedDraft.write(pairedDraftRevision, secondNativePairedDraft);
  await waitForDraftText(secondNativePairedDraft);
  const routes = await pairedDraft.writeRoutes(pairedDraftRevision, "images");
  const references = new AndroidScreen();
  for (const label of [`Task link ${pairedTaskLinkLabel}`, `Project link ${pairedProjectLinkLabel}`, "Workspace path images"]) {
    await references.wait(node => node.enabled && (node.contentDescription === label || node.text === label), label);
  }
  await fill("Task message", nativePairedRouteEdit);
  pairedDraftRevision = await pairedDraft.waitForMobileRouteEdit(routes.draft, routes.revision);
  await pairedDraft.write(pairedDraftRevision);
  await waitForDraftText("");
  await waitNode(node => node.text === taskName, "original task title after receiving both paired revisions");
  await completeStep();

  await beginStep("tap-conversation-share-row");
  try {
    await tap("More actions for You", true);
    await tap("Share as image");
    await waitNode((node) => node.text === "1 selected", "original share selection");
    const message = () => scrollToNode((node) => node.text === prompt, "the visible user message body", "earlier");
    await interaction("tap", async () => tapNode(await message(), true));
    await waitNode((node) => node.text === "0 selected", "deselected by tapping the message body");
    await interaction("tap", async () => tapNode(await message(), true));
    await waitNode((node) => node.text === "1 selected", "reselected by tapping the message body");
    await screenshot("share-selection");
    await tap("Cancel");
    await waitNode((node) => node.contentDescription === "Task actions", "task restored after share selection");
  } catch (error) {
    await screenshot("share-selection-error").catch(() => undefined);
    throw error;
  }
  await completeStep();
  await beginStep("quote-selected-message-text");
  try {
    const quoteCases = [
      { body: prompt, word: "Show", chip: "Quote from your message", label: "Quoted text from your message",
        menu: "native-user-quote-menu", evidence: "native-user-message-quote" },
      { body: plainAnswer, word: "Read", chip: "Quote from Assistant", label: "Quoted assistant text",
        menu: "native-assistant-quote-menu", evidence: "native-assistant-message-quote" }
    ] as const;
    for (const quote of quoteCases) {
      const source = await waitForStableMessage(quote.body);
      const x = String(Math.round(source.bounds.x1 + Math.min(12, (source.bounds.x2 - source.bounds.x1) / 2)));
      const y = String(Math.round((source.bounds.y1 + source.bounds.y2) / 2));
      console.log(JSON.stringify({ phase: "native-message-quote-selection", menu: quote.menu, bounds: source.bounds,
        point: { x: Number(x), y: Number(y) } }));
      await interaction("swipe", () => adb("shell", "input", "swipe", x, y, x, y, "750"));
      await tapSystemMessageQuote(quote.menu);
      await tap("View quote: " + quote.chip);
      await waitNode((node) => node.text === quote.word && node.contentDescription === quote.label, "the exact selected word");
      await screenshot(quote.evidence);
      await tap("Remove " + quote.chip);
      await waitNode((node) => node.contentDescription === "Task actions", "task restored after removing the quotation");
    }
    await waitForDraftText("");
    await pairedDraft.waitForEmpty();
    expect(current.adapter(profile.id).sendCalls.map((input) => input.text)).toEqual([prompt]);
  } catch (error) {
    await screenshot("native-message-quote-error").catch(() => undefined);
    throw error;
  }
  await completeStep();
  await beginStep("open-image-gallery");
  await tap("Workspace image", true);
  const gallery = new AndroidScreen();
  await gallery.wait((node) => node.text === "pixel.png" || node.contentDescription?.includes("pixel.png") === true, "native image gallery");
  await gallery.wait((node) => node.contentDescription === "Copy image" && node.enabled, "native gallery decode readiness");
  const galleryOpenedAt = Date.now();
  await waitFor(nodes, (items) => Date.now() - galleryOpenedAt >= 13_000
    && items.some((node) => node.text === "pixel.png")
    && items.some((node) => node.contentDescription === "Copy image" && node.enabled),
  "native gallery retained across scheduled observations", 22_000);
  await screenshot("gallery");
  await completeStep();
  await beginStep("toggle-image-chrome");
  await toggleImageChrome("gallery-chrome-hidden", "gallery-chrome-error");
  await completeStep();
  await beginStep("zoom-image-gallery");
  const densityMatch = (await adb("shell", "wm", "density")).match(/(?:Physical|Override) density: (\d+)/gu)?.at(-1)?.match(/(\d+)/u);
  if (!densityMatch) throw new Error("The isolated native display density was unavailable.");
  const pixelsPerPoint = Number(densityMatch[1]) / 160;
  const canvas = await waitNode((node) => node.contentDescription === "Image preview pixel.png", "native gallery gesture canvas");
  const x = Math.round((canvas.bounds.x1 + canvas.bounds.x2) / 2);
  const y = Math.round((canvas.bounds.y1 + canvas.bounds.y2) / 2);
  await interaction("double-tap", () => adb("shell", `input tap ${x} ${y}; input tap ${x} ${y}`));
  await waitNode((node) => node.text?.includes("2.5") === true, "native double-tap zoom");
  await interaction("tap", () => adb("shell", "input", "tap", String(x), String(y)));
  const zoomTapAt = Date.now();
  await waitFor(nodes, (items) => Date.now() - zoomTapAt >= 400
    && items.some((node) => node.text?.includes("2.5") === true)
    && items.some((node) => node.contentDescription === "Copy image" && node.enabled), "zoomed tap keeps the gallery open", 5_000);
  await screenshot("gallery-zoomed");
  await completeStep();
  await beginStep("short-image-drag");
  await tap("Reset");
  await waitNode((node) => node.text?.includes("1.0") === true, "native gallery zoom reset");
  await interaction("swipe", () => adb("shell", "input", "swipe", String(x), String(y), String(x), String(y + Math.round(90 * pixelsPerPoint)), "900"));
  const shortDragAt = Date.now();
  await waitFor(nodes, (items) => Date.now() - shortDragAt >= 1_000
    && items.some((node) => node.contentDescription === "Copy image" && node.enabled), "short native vertical drag returns to the gallery", 5_000);
  await screenshot("gallery-drag-reset");
  await toggleImageChrome("gallery-chrome-after-drag-hidden", "gallery-chrome-after-drag-error");
  await completeStep();
  await beginStep("vertical-dismiss-image");
  const verticalCanvas = await waitNode((node) => node.contentDescription === "Image preview pixel.png", "native gesture canvas with controls restored");
  const distance = Math.round(160 * pixelsPerPoint);
  expect(verticalCanvas.bounds.y2 - verticalCanvas.bounds.y1).toBeGreaterThan(distance + 20);
  const startY = Math.round(Math.min((verticalCanvas.bounds.y1 + verticalCanvas.bounds.y2) / 2, verticalCanvas.bounds.y2 - distance - 10));
  await interaction("swipe", () => adb("shell", "input", "swipe", String(x), String(startY), String(x), String(startY + distance), "600"));
  await waitNode((node) => node.text === taskName, "task restored after a native vertical dismissal");
  await screenshot("gallery-dismissed");
  await completeStep();
  await beginStep("close-image-gallery");
  await tap("Workspace image", true);
  const closeGallery = new AndroidScreen();
  await closeGallery.wait((node) => node.contentDescription === "Copy image" && node.enabled, "gallery restored before explicit native close");
  await closeGallery.tap("Close");
  await waitNode((node) => node.text === taskName, "task restored after closing the gallery");
  await screenshot("resource-links");
  await completeStep();
  await beginStep("system-back-from-image-gallery");
  await tap("Workspace image", true);
  await waitNode((node) => node.contentDescription === "Copy image" && node.enabled, "gallery decoded before Android Back");
  await interaction("system-back", () => adb("shell", "input", "keyevent", "KEYCODE_BACK"));
  await waitNode((node) => node.text === taskName, "the original task after Android Back from the gallery");
  await screenshot("gallery-system-back");
  await completeStep();
  await beginStep("open-canonical-file");
  await tap("README.md:2:4", true, true);
  const canonical = new AndroidScreen();
  await canonical.wait((node) => node.text?.includes("focus line") === true, "canonical file contents");
  await screenshot("file-opened");
  await canonical.wait((node) => node.text === "Line 2" || node.contentDescription === "Line 2", "canonical file line focus");
  await completeStep();
  await beginStep("copy-file-source");
  await tap("Source");
  await tap("Copy source");
  await waitNode((node) => node.text === "Copied.", "native file source copy completion");
  await screenshot("file");
  await completeStep();

  await beginStep("force-stop-and-reconnect");
  if (evidence!.httpConnect !== undefined) evidence!.httpConnect.beforeRestart = current.httpConnectRequests;
  await interaction("force-stop", () => adb("shell", "am", "force-stop", packageName));
  expect((await adb("shell", "pidof", packageName)).trim()).toBe("");
  // The quotation flow also updates the draft, so start from its final head.
  pairedDraftRevision = await pairedDraft.waitForEmpty();
  pairedDraftRevision = await pairedDraft.write(pairedDraftRevision, offlineDraft);
  await pairedDraft.assertTextAtRevision(pairedDraftRevision, offlineDraft);
  await connectSavedAndroidNode();
  await openFixtureTask();
  const restored = new AndroidScreen();
  await restored.wait((node) => node.text === taskName, "restored native task title");
  await restored.wait((node) => node.enabled && node.clickable && (node.contentDescription === "Files" || node.text === "Files"),
    "restored task Files action", 45_000);
  // The header can appear before the paired editor is ready. Observe the cold
  // install before moving the timeline, then check it again after the gesture.
  try {
    await waitForDraftText(offlineDraft, true);
    await pairedDraft.assertTextAtRevision(pairedDraftRevision, offlineDraft);
    expect((await restored.refresh()).some(node => shows(node, "Input requests are temporarily unavailable."))).toBe(false);
    await screenshot("paired-draft-reopened");
  } catch (error) {
    await screenshot("paired-draft-reopen-error").catch(() => undefined);
    await pairedDraft.assertTextAtRevision(pairedDraftRevision, offlineDraft);
    throw error;
  }
  await scrollToNode((node) => node.text?.includes(prompt) === true, "persisted native task input", "earlier");
  await completeStep();

  await beginStep("restore-and-return-paired-draft");
  try {
    await waitForDraftText(offlineDraft);
    await pairedDraft.assertTextAtRevision(pairedDraftRevision, offlineDraft);
  } catch (error) {
    await screenshot("paired-draft-after-scroll-error").catch(() => undefined);
    throw error;
  }
  pairedDraftRevision = await pairedDraft.write(pairedDraftRevision);
  await waitForDraftText("");
  const nativeDraft = "Draft returned from native Android";
  await fill("Task message", nativeDraft);
  pairedDraftRevision = await pairedDraft.waitForMobileText(nativeDraft, pairedDraftRevision);
  await pairedDraft.write(pairedDraftRevision);
  await waitForDraftText("");
  await completeStep();

  await beginStep("restore-canonical-file");
  await tap("README.md:2:4", true, true);
  // Allow the complete message, directory and preview handoff before checking the native focus marker.
  await waitNode((node) => node.text === "Line 2" || node.contentDescription === "Line 2", "restored canonical file line focus", 50_000);
  await assertRestoredMarkdown();
  await screenshot("restored");
  expect(current.adapter(profile.id).sendCalls).toHaveLength(1);
  expect(current.application.store.listRuns({ sessionId })).toHaveLength(1);
  expect(current.application.store.listConnections().filter((connection) => connection.deviceId === mobileDevices[0]!.id)).toHaveLength(1);
  expect(await adb("logcat", "-b", "crash", "-d", "-v", "brief")).not.toMatch(/app\.joko\.mobile|ReactNativeJS|Hermes/u);
  if (evidence!.httpConnect !== undefined) {
    evidence!.httpConnect.afterRestore = current.httpConnectRequests;
    expect(current.httpConnectRequests).toBeGreaterThan(evidence!.httpConnect.beforeRestart!);
  }
  const run = current.application.store.listRuns({ sessionId })[0]!;
  expect((await manager.clients.run.getRun({ runId: run.descriptor.id })).run?.state).toBe(RunState.SUCCEEDED);
  await completeStep();

  await beginStep("system-back-from-files");
  await tap("Back to Files");
  await tap("Back to Task");
  const fileMenu = new AndroidScreen();
  await fileMenu.wait((node) => node.text === taskName, "original task before opening Files");
  await fileMenu.tap("Files");
  await waitNode((node) => node.contentDescription === "Open directory html-guide" && node.enabled, "task Files root contents");
  await interaction("system-back", () => adb("shell", "input", "keyevent", "KEYCODE_BACK"));
  await waitFor(nodes, (items) => items.some(node => node.text === taskName)
    && items.some(node => node.contentDescription === "Back to Tasks")
    && !items.some(node => node.contentDescription === "Back to Task"), "original task after Android Back on Files", 15_000);
  await completeStep();

  await beginStep("check-private-input");
  await waitFor(nodes, items => items.some(node => node.text === taskName) && items.some(node => shows(node, "Back to Tasks")),
    "the original paired task immediately before account verification", 15_000);
  const verification = await provisionMobileVerification(current, sessionId, AbortSignal.timeout(90_000));
  const card = new AndroidScreen();
  const checkButton = (node: AndroidUiNode) => node.enabled && node.clickable && shows(node, "Check account");
  const cancelButton = (node: AndroidUiNode) => node.enabled && node.clickable && shows(node, "Cancel input");
  const challenge = (items: readonly AndroidUiNode[]) => items.some(checkButton) && items.some(cancelButton)
    && items.some(node => shows(node, "Current sign-in QR code") && node.clickable && node.enabled)
    && items.some(node => shows(node, "Open on this device · accounts.google.com") && node.clickable && node.enabled)
    && items.some(node => shows(node, "Refresh step") && node.clickable && node.enabled);
  await waitFor(() => card.refresh(), challenge, "the original task's private verification dialog", 25_000);
  expect(card.current()?.some(node => ["Copy QR content", "Copy QR image", "Share QR image"].some(label => shows(node, label)))).toBe(false);
  expect(JSON.stringify(card.current())).not.toContain("fixture-only");
  await screenshot("private-input");
  await card.tap("Check account");
  await waitFor(async () => verification.checks, value => value === 1, "one private account check");
  await waitFor(() => card.refresh(), challenge, "the open verification dialog after checking", 25_000);
  expect(verification.ends).toBe(0);
  await card.tap("Cancel input");
  await waitFor(async () => verification.ends, value => value === 1, "verified request cancellation");
  await waitFor(nodes, items => items.some(node => node.text === taskName)
    && !items.some(node => shows(node, "Check account") || shows(node, "Cancel input") || shows(node, "Input requests are temporarily unavailable.")),
    "the original task after cancelling the input request", 25_000);
  expect(verification.checks).toBe(1);
  expect((await manager.clients.inputHandoff.listInputHandoffTasks({})).tasks).toEqual([]);
  expect(current.adapter(profile.id).sendCalls.map(input => input.text)).toEqual([prompt]);
  expect(current.application.store.listRuns({ sessionId })).toHaveLength(1);
  await completeStep();

  const action = (label: string) => (node: AndroidUiNode) => node.enabled && node.clickable && shows(node, label);
  await beginStep("share-login-qr");
  if (!readerInstalled) throw new Error("Missing the test-signed QR receiver on the isolated AVD.");
  const receiver = readerPackage + "/.QrReceiver";
  await adb("shell", "pm", "enable", receiver);
  try {
    const finish = await login.open(current, sessionId);
    await waitNode(action("View sign-in QR code"), "the ordinary login code on the original task");
    await tap("View sign-in QR code");
    await waitFor(nodes, items => items.some(action("Share QR image")) && items.some(action("Copy QR image"))
      && !items.some(node => shows(node, "Check account")), "the ordinary QR actions");
    await tap("Share QR image");
    const select = async (target: (node: AndroidUiNode) => boolean, label: string) => {
      const items = await waitFor(nativeHierarchy, rows => rows.some(target), label, 25_000);
      const matches = items.filter(target);
      expect(matches).toHaveLength(1);
      return matches[0]!;
    };
    let swipes = 0;
    const choice = await waitFor(async () => {
      const next = qrChooserAction(await nativeHierarchy());
      if (!next) return;
      if ("swipe" in next) {
        if (swipes++ >= 4) throw new Error("The system chooser did not list the local QR receiver.");
        const { x, from, to } = next.swipe;
        await interaction("swipe", () => adb("shell", "input", "swipe", String(x), String(from), String(x), String(to), "540"));
        return;
      }
      await screenshot("login-qr-chooser");
      const stable = qrChooserAction(await nativeHierarchy());
      if (stable && "receiver" in stable && isDeepStrictEqual(next.receiver.bounds, stable.receiver.bounds)) return stable.receiver;
    }, node => !!node, "the local QR receiver in the system chooser", 25_000);
    await interaction("tap", () => tapNode(choice!));
    const read = await select(node => node.packageName === readerPackage && action("Read shared QR")(node), "the delayed receiver action");
    await interaction("tap", () => tapNode(read));
    await select(node => node.packageName === readerPackage && shows(node, "Received " + login.sha256), "the exact verified JPEG digest");
    await screenshot("login-qr-received");
    await interaction("system-back", () => adb("shell", "input", "keyevent", "KEYCODE_BACK"));
    await waitFor(nodes, items => items.some(node => node.text === taskName) && items.some(action("View sign-in QR code"))
      && !items.some(node => shows(node, "Share QR image")), "the original request after the chooser closed", 40_000);
    finish();
    expect((await manager.clients.inputHandoff.listInputHandoffTasks({})).tasks).toEqual([]);
    expect(current.adapter(profile.id).sendCalls.map(input => input.text)).toEqual([prompt]);
  } catch (error) {
    await screenshot("login-qr-error").catch(() => undefined);
    throw error;
  } finally { await adb("shell", "pm", "disable", receiver); }
  await completeStep();

  await beginStep("zoom-workspace-diagram");
  await tap("Files");
  await tap("Open directory html-guide");
  await verifyAndroidDiagramPinch();
  await completeStep();

  await beginStep("browse-workspace-html");
  const detailsAddress = "html-guide/details.html#chapter";
  const isAddressField = (node: AndroidUiNode) => node.className === "android.widget.EditText" && node.contentDescription === "Page address";
  const waitAddress = (value: string, page = new AndroidScreen()) => page.wait((node) => isAddressField(node) && (node.text ?? "") === value,
    value === "" ? "cleared HTML address field" : "HTML display path " + value);
  const verifyPage = async (value: string, text: string, frame: EvidenceScreenshot) => {
    const page = new AndroidScreen();
    await waitAddress(value, page);
    await assertAndroidWebViewText(text, frame, undefined, page.current());
  };
  const chapter = "Workspace guide chapter";
  const refreshedChapter = "Refreshed Workspace guide chapter";
  await tap("Preview file large.html");
  await waitAddress("html-guide/large.html");
  // The link is created only after the external local script and its JSON
  // request both succeed, beyond the inline document limit.
  await tapWorkspaceGuideLink(isAddressField, "html-guide/large.html", "html-large-link");
  await verifyPage("html-guide/assets/large.htm#chapter", "Large workspace chapter", "html-large-chapter");
  await tap("Previous page");
  await verifyPage("html-guide/large.html", "Open the guide", "html-large-back");
  await guide.verify();
  await tap("Back to Files");
  await tap("Preview file index.html");
  await waitAddress("html-guide/index.html");
  await tapWorkspaceGuideLink(isAddressField);
  await verifyPage(detailsAddress, chapter, "html-guide-chapter");
  await tap("Previous page");
  await verifyPage("html-guide/index.html", "Open the guide", "html-guide-back");
  await tap("Next page");
  await verifyPage(detailsAddress, chapter, "html-guide-forward");
  await writeFile(join(current.workspaceDirectory, "html-guide", "details.html"),
    `<meta name="viewport" content="width=device-width"><h1 id="chapter">${refreshedChapter}</h1>`);
  try {
    await interaction("tap", async () => {
      const refresh = await waitFor(async () => {
        const items = await nodes();
        const address = items.find(node => isAddressField(node) && node.text === detailsAddress);
        const next = items.find(node => node.contentDescription === "Next page" && node.bounds.x2 > node.bounds.x1);
        if (!address || !next) return undefined;
        return items.find(node => node.enabled && node.clickable && node.contentDescription === "Refresh"
          && node.bounds.x1 >= next.bounds.x2 && node.bounds.x2 > node.bounds.x1
          && node.bounds.y1 < next.bounds.y2 && node.bounds.y2 > next.bounds.y1 && node.bounds.y2 <= address.bounds.y1);
      }, (node) => node !== undefined, "Refresh in the native HTML navigation row", 15_000);
      await tapNode(refresh!);
    });
    await verifyPage(detailsAddress, refreshedChapter, "html-guide");
  } catch (error) {
    await screenshot("html-guide-refresh-error").catch(() => undefined);
    const observed = await nodes(Date.now() + 5_000).catch(() => []);
    throw new Error("The refreshed Workspace document did not render. Native nodes: " + JSON.stringify(observed.slice(0, 80)
      .map(node => ({ text: node.text?.slice(0, 180), label: node.contentDescription?.slice(0, 160), bounds: node.bounds }))), { cause: error });
  }
  await completeStep();

  await beginStep("open-isolated-html-website");
  const websiteEvidence = { addressEntered: false, copiedAddressVerified: false, requestCount: 0, requestsWithCredentials: 0 };
  evidence!.website = websiteEvidence;
  const site = createServer((request, response) => {
    if (request.url !== "/viewer") { response.writeHead(404).end(); return; }
    websiteEvidence.requestCount += 1;
    if (request.headers.authorization !== undefined || request.headers.cookie !== undefined) {
      websiteEvidence.requestsWithCredentials += 1;
    }
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(
      '<meta name="viewport" content="width=device-width"><h1>Isolated website fixture</h1>');
  });
  await new Promise<void>((resolve, reject) => {
    site.once("error", reject); site.listen(0, "127.0.0.1", () => { site.removeListener("error", reject); resolve(); });
  });
  const sitePort = site.address();
  let siteReverse: string | undefined;
  try {
    if (!sitePort || typeof sitePort === "string") throw new Error("The owned website fixture has no TCP address.");
    const port = "tcp:" + sitePort.port;
    await adb("reverse", port, port); siteReverse = port;
    const url = `http://127.0.0.1:${sitePort.port}/viewer`;
    const addressField = await waitAddress(detailsAddress);
    await interaction("text-entry", async () => {
      try {
        await tapNode(addressField);
        // Replace the selection in the real native field after React Native has adopted the clear.
        await adb("shell", "input", "keycombination", "KEYCODE_CTRL_LEFT", "KEYCODE_A");
        await adb("shell", "input", "keyevent", "KEYCODE_DEL");
        await waitAddress("");
        await adb("shell", "input", "text", `'${url}'`);
        await waitAddress(url);
        websiteEvidence.addressEntered = true;
      } catch (error) {
        await screenshot("html-website-address-error").catch(() => undefined);
        const observed = await nodes(Date.now() + 5_000).catch(() => []);
        throw new Error(`Native HTML address entry did not settle. Address field: ${JSON.stringify(observed.find(isAddressField)?.text ?? null)}`, { cause: error });
      }
    });
    expect(websiteEvidence.requestCount).toBe(0);
    try {
      await interaction("tap", async () => {
        const open = await waitFor(async () => {
          const items = await nodes();
          const field = items.find(node => isAddressField(node) && node.text === url);
          if (field === undefined) return undefined;
          return items.find(node => node.enabled && node.clickable && node.contentDescription === "Open"
            && node.bounds.x1 >= field.bounds.x2 && node.bounds.x2 > node.bounds.x1
            && node.bounds.y1 < field.bounds.y2 && node.bounds.y2 > field.bounds.y1);
        }, (node) => node !== undefined, "Open in the native HTML address row", 15_000);
        await tapNode(open!);
      });
      await waitFor(async () => websiteEvidence.requestCount, (count) => count > 0, "request to the isolated website fixture", 25_000);
      await assertAndroidWebViewText("Isolated website fixture", "html-website");
      expect(websiteEvidence.requestsWithCredentials).toBe(0);
      const actions = await waitFor(nodes, items => ["Copy address", "Share address", "Back to file"].every(label => items.some(action(label))),
        "website address actions and a direct return to the original document", 15_000);
      for (const label of ["Copy path", "Source", "Share index.html", "Add index.html to composer"]) {
        expect(actions.some(node => shows(node, label))).toBe(false);
      }
      await tap("Copy address");
      await interaction("text-entry", async () => {
        await tapNode(await waitAddress(url));
        await adb("shell", "input", "keycombination", "KEYCODE_CTRL_LEFT", "KEYCODE_A");
        await adb("shell", "input", "keyevent", "KEYCODE_DEL");
        await waitAddress("");
        await adb("shell", "input", "keyevent", "KEYCODE_PASTE");
        await waitAddress(url);
        websiteEvidence.copiedAddressVerified = true;
      });
      await screenshot("html-website-copied");
      await tap("Previous page");
      await verifyPage(detailsAddress, refreshedChapter, "html-guide-returned");
      expect(websiteEvidence.requestsWithCredentials).toBe(0);
    } catch (error) {
      await screenshot("html-website-render-error").catch(() => undefined);
      const observed = await nodes(Date.now() + 5_000).catch(() => []);
      const messages = observed.flatMap(node => [node.text, node.contentDescription]).filter(value =>
        value === "Enter a valid web address without credentials." || value === "Could not load this website. Refresh or return to the file.");
      throw new Error(`Native HTML website step failed after ${websiteEvidence.requestCount} fixture requests. Address: ${JSON.stringify(observed.find(isAddressField)?.text ?? null)}. UI messages: ${JSON.stringify(messages)}`, { cause: error });
    }
  } finally {
    try { if (siteReverse !== undefined) await adb("reverse", "--remove", siteReverse); }
    finally { site.closeAllConnections(); await new Promise<void>((resolve) => site.close(() => resolve())); }
  }
  await completeStep();

  await beginStep("choose-task-model-favorite");
  await tap("Back to Files");
  await tap("Back to Task");
  await tap("Task actions");
  await tap("Controls", true);
  const beforeModel = (await manager.clients.session.getSession({ sessionId })).session?.model;
  const beforeRuntime = (await manager.clients.session.getSessionRuntimeControl({ sessionId })).control;
  expect(beforeModel).toBeUndefined();
  expect(beforeRuntime).toBeDefined();
  const favorite = await inspectAndroidModelFavorites("task-model-favorites");
  await interaction("tap", () => tapNode(favorite));
  expect((await manager.clients.session.getSession({ sessionId })).session?.model).toEqual(beforeModel);
  expect((await manager.clients.session.getSessionRuntimeControl({ sessionId })).control).toEqual(beforeRuntime);
  await tap("Apply model settings", true);
  const applied = await waitFor(async () => (await manager.clients.session.getSession({ sessionId })).session?.model,
    model => model?.model?.providerId === favoriteModel.providerId && model.model.modelId === favoriteModel.modelId
      && model.effortId === "medium" && decodeModelSpeed(model) === true, "exact favorite model settings on the original task", 20_000);
  expect(applied).toMatchObject({ model: favoriteModel, effortId: "medium" });
  const confirmedRuntime = (await manager.clients.session.getSessionRuntimeControl({ sessionId })).control;
  expect(confirmedRuntime).toMatchObject({ generation: beforeRuntime!.generation + 1n,
    effective: { backendId: profile.id, ...favoriteModel, effort: "medium" } });
  expect(decodeModelSpeed(confirmedRuntime!.effective!)).toBe(true);
  expect(confirmedRuntime?.pending).toBeUndefined();
  expect(current.application.store.listRuns({ sessionId })).toHaveLength(1);
  await waitFor(nodes, items => !items.some(node => node.contentDescription === "Close task controls")
    && items.some(node => node.contentDescription === "Back to Tasks"), "original task after model confirmation", 15_000);
  await completeStep();

  await beginStep("inspect-new-task-model-favorites");
  await tap("Back to Tasks");
  const openNew = await waitNode(node => node.clickable && node.enabled && (node.contentDescription === "New task"
    || node.contentDescription === "New" || node.text === "New"), "native New task action");
  await interaction("tap", () => tapNode(openNew));
  const projectLabel = `Project ${profile.displayName} target`;
  const project = await waitNode(node => node.enabled && node.clickable && node.contentDescription === projectLabel,
    "original project on the new-task form");
  await interaction("tap", () => tapNode(project));
  await waitNode(node => node.contentDescription === projectLabel && (node.selected === true || node.checked === true),
    "selected original project on the new-task form");
  await tap("Model", true);
  await inspectAndroidModelFavorites("new-task-model-favorites");
  const tasks = await manager.clients.session.listSessions({ targetId: current.targetId(profile.id) });
  expect(tasks.sessions.map(task => task.sessionId)).toEqual([sessionId]);
  await completeStep();

  await beginStep("confirm-cross-project-import");
  await tap("Model", true);
  await tap("Back to Tasks", true);
  await tap("Open menu");
  await tap("Settings", true);
  await tap("Import from other AI tools", true);
  await tap("Pi (1)", true);
  const pi = await waitNode(node => node.enabled && node.clickable && node.contentDescription === mobileImportPiTitle,
    "Pi task in its project and source filter");
  expect((await nodes()).some(node => node.contentDescription === mobileImportCodexTitle)).toBe(false);
  await interaction("tap", () => tapNode(pi));
  await tap("Codex (1)", true);
  const codex = await waitNode(node => node.enabled && node.clickable && node.contentDescription === mobileImportCodexTitle,
    "Codex task in its separate project and source filter");
  expect((await nodes()).some(node => node.contentDescription === mobileImportPiTitle)).toBe(false);
  await interaction("tap", () => tapNode(codex));
  await tap("Import (2)");
  expect((await manager.clients.session.listSessions({})).sessions.map(task => task.sessionId)).toEqual([sessionId]);
  await tap("Confirm import (2)");
  await waitNode(node => node.text === "Importing 2 tasks", "running cross-project batch");
  const { job: importing } = await manager.clients.externalSessionImport.getExternalSessionImportJob({});
  expect(importing).toMatchObject({ status: "running", requestId: expect.any(String) });
  expect(importing?.items.map(item => item.source).sort()).toEqual(["codex", "pi"]);
  await screenshot("cross-project-import-progress");
  await completeStep();

  const verifyImportedHistory = async () => {
    await beginStep("open-imported-history");
    externalImport.release();
    await waitNode(node => node.text === "Imported 2 tasks", "two completed items in the original import batch");
    const { job: completed } = await manager.clients.externalSessionImport.getExternalSessionImportJob({ requestId: importing!.requestId });
    expect(completed?.status).toBe("done");
    expect(completed?.items.map(item => item.status)).toEqual(["ready", "ready"]);
    await externalImport.verify(current, manager, sessionId);
    const imported = await waitNode(node => node.enabled && node.clickable && node.resourceId?.endsWith(`mobile-session-import-result-${mobileImportCodexKey}`) === true,
      "the imported Codex task action");
    await screenshot("cross-project-import-result");
    await interaction("tap", () => tapNode(imported));
    await waitFor(nodes, items => items.some(node => node.contentDescription === "Back to Tasks")
      && items.some(node => node.text === mobileImportCodexTitle)
      && items.some(node => node.text === mobileImportCodexAnswer || node.contentDescription === mobileImportCodexAnswer),
      "the original Codex title and reply after opening the import receipt", 25_000);
    expect(current.adapter(profile.id).sendCalls.map(input => input.text)).toEqual([prompt]);
    await completeStep();
  };

  const deviceId = mobileDevices[0]!.id, connectionId = mobileConnections[0]!.id;
  let photoGroups: ReturnType<typeof provisionNativeGroupPhotos> | undefined;
  const groups = () => photoGroups ??= provisionNativeGroupPhotos(manager, profile.id);
  let inspectOfflineCreation: ((stage: string) => void) | undefined;
  const proofs = [
    ["imported history", verifyImportedHistory],
    ["protected Workspace PDF", () => verifyAndroidProtectedPdf(current, sessionId)],
    ["accepted input and delivery", () => verifyAndroidAcceptedInput(current, manager, profile.id, connectionId)],
    ["unsaved Automation draft", () => verifyAndroidAutomationDraft(manager)],
    ["wallpaper appearance", () => verifyAndroidReadingAppearance(current, manager, profile.id)],
    ["runtime handoff", () => verifyAndroidRuntimeHandoff(current, manager, profile.id)],
    ["offline task creation", () => verifyAndroidOfflineCreation(current, manager, profile.id, projectLabel, deviceId, connectionId,
      inspect => { inspectOfflineCreation = inspect; })],
    ["original group photos", () => verifyAndroidGroupPhotos(current, manager, groups, connectionId)],
    ["original group HTML", () => verifyAndroidGroupHtml(current, manager, groups, connectionId)],
    ["Android paired notifications", () => verifyAndroidDirectDelivery(current, manager, profile.id, connectionId)],
    // Keep CONNECT-only builds isolated from direct loopback listeners.
    ...(connectionTransport === "http-connect" ? [] : [
      ["paired computer actions", () => verifyAndroidComputers(current, manager)] as const
    ])
  ] as const;
  const failures: Error[] = [];
  let recoverHome = false;
  for (const [label, verify] of proofs) {
    try {
      // Both proofs perform their own mandatory stop and saved-node reconnect.
      if (recoverHome && label !== "paired computer actions" && label !== "Android paired notifications") {
        // A failed assertion still fails the job. Reopen the same app and saved
        // node so the next independent task can provide its own receipt.
        await stopAndroidApplication();
        await connectSavedAndroidNode();
      }
      await verify();
      recoverHome = false;
    } catch (error) {
      // Preserve the actual failing checkpoint even if a later proof exhausts
      // the outer job budget. Do not log account, password or input text.
      const failedStep = activeStep?.name;
      if (failedStep === "restore-offline-task-creation" || failedStep === "update-local-group-photo" || failedStep === "update-network-group-photo") {
        inspectOfflineCreation?.(failedStep);
      }
      console.info(JSON.stringify({ phase: "android-proof-failure", label, step: failedStep,
        actions: activeStep?.actions.map(action => action.type), error: error instanceof Error ? error.name : "unknown" }));
      if (failedStep === "android-background-notification") {
        await screenshot("android-background-error").catch(() => undefined);
        await adb("shell", "cmd", "statusbar", "collapse").catch(() => undefined);
      }
      if (failedStep === "open-imported-history") await screenshot("cross-project-import-error").catch(() => undefined);
      if (failedStep === "restore-offline-task-creation" && inspectOfflineCreation) await screenshot("offline-creation-error").catch(() => undefined);
      if (failedStep === "settle-restored-input") await screenshot("settled-input-error").catch(() => undefined);
      if (failedStep === "update-local-group-photo" || failedStep === "update-network-group-photo")
        await screenshot("group-settings-error").catch(() => undefined);
      if (failedStep === "browse-computer-extensions" || failedStep === "consent-to-task-diagnostics" || failedStep === "withdraw-account-invitation"
        || failedStep === "read-account-member-note" || failedStep === "view-plugin-screen" || failedStep === "play-plugin-shortcut"
        || failedStep === "read-group-html" || failedStep === "leave-automation-draft" || failedStep === "toggle-group-favorite"
        || failedStep === "restore-worker-choices" || failedStep === "check-project-branches" || failedStep === "read-task-checkout" || failedStep === "switch-automation-computers")
        await screenshot(`${failedStep}-error`).catch(() => undefined);
      failActiveStep();
      await persistEvidence();
      failures.push(new Error(`Native ${label} failed`, { cause: error }));
      recoverHome = true;
    }
  }
  if (failures.length) throw new AggregateError(failures, "The packaged Android checks did not all pass.");
}

const shows = (item: AndroidUiNode, value: string): boolean => item.text === value || item.contentDescription === value;
const androidKeyboardVisible = async (): Promise<boolean> =>
  /\bmInputShown=true\b/u.test(await adb("shell", "dumpsys", "input_method"));

async function verifyAndroidComputers(first: OrchestratorE2eFixture, manager: PairedClient): Promise<void> {
  await beginStep("pair-another-computer");
  await stopAndroidApplication();
  await connectSavedAndroidNode();
  await returnToAndroidTasks();
  const second = await provisionMobileComputer("android");
  const { origin, publicKey, title, ledger, extension } = second.inputs;
  const port = "tcp:" + new URL(origin).port;
  let reversed = false;
  try {
    expect(origin).not.toBe(first.baseUrl);
    expect(publicKey).not.toBe(first.application.linkspanIdentity!.publicKey);
    await adb("reverse", port, port);
    reversed = true;
    await tap("Open menu");
    await tap("Switch or add Joko node", true);
    await tap("Add Joko node");
    const connectionMethods = new AndroidScreen();
    await connectionMethods.wait(item => shows(item, "Connect to Joko"), "the second node's configuration");
    await connectionMethods.tap("Manual configuration", true);
    await tap("HTTPS / WSS", true);
    await fill("Joko node address", origin, true);
    await fill("Trusted node invitation or public key", publicKey, true, true);
    await tap("Check node identity", true);
    const form = new AndroidScreen();
    const target = await form.scroll(item => item === visiblePairingRequest(form.current() ?? []),
      "the enabled pairing button after inspecting the second node", "later", undefined, true);
    let previous: AndroidUiNode | undefined = target;
    const stable = await waitFor(async () => {
      const current = visiblePairingRequest(await form.refresh());
      const same = previous && current && isDeepStrictEqual(previous.bounds, current.bounds);
      previous = current;
      return same ? current : undefined;
    }, item => item !== undefined, "a stable pairing button on the second node", 25_000);
    await interaction("tap", () => tapNode(stable!));
    const code = await second.pairingCode().catch(async error => {
      // Do not retry a potentially accepted request or export the pairing form.
      const latest = await nodes().catch(() => undefined);
      console.info(JSON.stringify({ phase: "second-node-request", bounds: stable!.bounds, observed: !!latest,
        requestEnabled: !!latest && !!visiblePairingRequest(latest),
        codeField: latest?.some(item => shows(item, "Pairing code")),
        sameIdentity: latest?.some(item => shows(item, "Identity: " + second.inputs.serverId)),
        pairingAvailable: latest?.some(item => (item.text ?? item.contentDescription)?.endsWith("Pairing available")) }));
      throw error;
    });
    await fill("Pairing code", code, true);
    await tap("Pair this device", true);
    await waitNode(item => item.enabled && shows(item, "Open task " + title), "second node's Pi task", 45_000);
    await completeStep();

    await beginStep("read-computer-usage");
    await assertMobileUsageComparison(manager);
    await tap("Open menu");
    await tap("Settings", true);
    await tap("Usage and quotas", true);
    const computer = (url: string) => (item: AndroidUiNode) => item.enabled && item.clickable
      && item.contentDescription?.endsWith(" · " + url) === true;
    const sourcePicker = new AndroidScreen();
    await sourcePicker.wait(item => shows(item, "Choose automatically") && item.enabled && item.clickable, "the automatic usage action");
    await sourcePicker.scroll(computer(first.baseUrl), "the first paired computer's usage action");
    await sourcePicker.scroll(computer(origin), "the second paired computer's usage action", "later", undefined, true);
    await sourcePicker.tap("All paired computers", true);
    const daily = new AndroidScreen();
    await daily.scroll(item => shows(item, "Today’s tokens"), "one daily ledger across paired computers", "later", undefined, true);
    for (const address of [first.baseUrl, origin]) {
      await daily.scroll(item => item.text?.includes(" · " + address + " · ") === true,
        "a successful timestamped receipt from the original computer", "later", undefined, true);
    }
    await screenshot("usage-all");
    const source = await scrollToNode(computer(origin), "the original single-computer action", "earlier");
    await interaction("tap", () => tapNode(source));
    await scrollToNode(item => shows(item, ledger), "the exact usage on the second computer", "later", undefined, true);
    await screenshot("usage-source");
    const automatic = await scrollToNode(item => item.enabled && item.clickable && shows(item, "Choose automatically"),
      "the weekly usage comparison", "earlier");
    await interaction("tap", () => tapNode(automatic));
    const authorize = (item: AndroidUiNode) => item.enabled && item.clickable && shows(item, "Let widgets choose among these computers");
    const widget = new AndroidScreen();
    await widget.scroll(authorize, "the explicit automatic widget action", "later", undefined, true);
    await widget.scroll(item => item.text?.includes(" · " + origin + " · ") === true,
      "the automatically chosen computer's timestamped receipt", "earlier", undefined, true);
    await widget.scroll(item => shows(item, ledger), "the exact automatically selected ledger", "later", undefined, true);
    await screenshot("usage-automatic");
    const grant = await scrollToNode(authorize, "the widget permission action");
    await interaction("tap", () => tapNode(grant));
    await scrollToNode(item => shows(item, "Choose automatically · 2"), "both authorized widget computers", "earlier");
    await screenshot("usage-widget-sources");
    await completeStep();

    await beginStep("browse-computer-extensions");
    await interaction("system-back", () => adb("shell", "input", "keyevent", "KEYCODE_BACK"));
    const back = await scrollToNode(item => item.clickable && shows(item, "Back to Joko"), "return to Home", "earlier");
    await interaction("tap", () => tapNode(back));
    await tap("Open menu");
    await tap("Extensions", true);
    await waitNode(item => item.clickable && shows(item, "All computers"), "paired computer filters");
    // Both computers load independently. A later result can move the row
    // between capturing the list and sending the native tap.
    const installed = (item: AndroidUiNode) => item.clickable && item.enabled
      && item.contentDescription?.startsWith("View " + extension + " on ") === true && item.contentDescription.endsWith(origin);
    const ready = await waitFor(nodes, items => items.some(item => item.enabled && shows(item, "Refresh Extensions"))
      && items.some(installed), "the installed package after both computers have settled", 30_000);
    const original = ready.find(installed)!;
    await screenshot("extensions-all");
    const outage = interruptMobileCatalog(first, "android");
    try {
      const reconnect = (item: AndroidUiNode) => item.enabled && item.clickable && shows(item, "Switch or add Joko node");
      const unavailable = (item: AndroidUiNode) => item.text?.startsWith("Unavailable: ") === true;
      const complete = (item: AndroidUiNode) => item.enabled && shows(item, "Refresh Extensions");
      await tap("Refresh Extensions");
      await waitFor(nodes, items => items.some(unavailable) && items.some(reconnect) && items.some(complete) && items.some(installed),
        "the first catalog outage with the second computer still available", 30_000);
      await screenshot("extensions-unavailable");
      await tap("Switch or add Joko node");
      await waitFor(nodes, items => items.some(item => item.clickable && shows(item, "Saved nodes"))
        && items.some(item => shows(item, "Recheck")) && items.some(item => item.clickable && shows(item, "Back to Joko")),
      "the saved connection panel without switching tabs", 25_000);
      outage.restore();
      await tap("Back to Joko");
      await waitFor(nodes, items => items.some(complete) && items.some(installed) && items.some(item => shows(item, "All computers"))
        && !items.some(unavailable) && !items.some(reconnect), "a fresh two-computer catalog on return", 30_000);
      await outage.verify();
      await screenshot("extensions-restored");
    } finally { outage.close(); }
    const all = await waitNode(item => item.clickable && shows(item, "All computers"), "the computer filter row");
    const y = Math.round((all.bounds.y1 + all.bounds.y2) / 2);
    const width = Math.max(...ready.map(item => item.bounds.x2));
    const filter = async (address?: string, verifyOnly = false) => {
      const match = (item: AndroidUiNode) => item.clickable && item.enabled && item.bounds.y1 <= y && item.bounds.y2 >= y
        && (address ? computer(address)(item) : shows(item, "All computers"));
      // The order of saved profiles is local to the phone. Start each search at All.
      for (let move = 0; move <= 4; move++) {
        const button = (await nodes()).find(item => match(item) && item.bounds.x2 - item.bounds.x1 >= 48);
        if (button) {
          if (!verifyOnly) await interaction("tap", () => tapNode(button));
          await waitNode(item => match(item) && item.selected === true, "selected Extension computer");
          return;
        }
        if (move === 4) break;
        const left = String(Math.round(width * 0.15)), right = String(Math.round(width * 0.85));
        await interaction("swipe", () => adb("shell", "input", "swipe", address ? right : left, String(y),
          address ? left : right, String(y), "450"));
      }
      throw new Error("Missing the requested computer in the horizontal Extension filter.");
    };
    const unavailableMarket = (item: AndroidUiNode) => item.text?.startsWith("Unavailable: ") === true;
    const offered = (item: AndroidUiNode) => item.clickable && item.enabled
      && item.contentDescription === "View " + second.inputs.availablePackage + " on "
        + original.contentDescription!.slice(("View " + extension + " on ").length);
    await filter(first.baseUrl);
    await tap("Browse available Extensions");
    await waitFor(nodes, items => items.some(item => item.enabled && shows(item, "Refresh Extensions"))
      && items.some(item => shows(item, "Show installed Extensions")) && !items.some(unavailableMarket)
      && !items.some(installed) && !items.some(offered), "only the first computer's available packages", 30_000);
    const marketTarget = (url: string) => (item: AndroidUiNode) => computer(url)(item)
      && item.contentDescription!.startsWith("Available extensions on ");
    const marketSelector = await waitNode(marketTarget(first.baseUrl), "the first computer as the default market");
    await interaction("tap", () => tapNode(marketSelector));
    const otherMarket = await waitNode(item => computer(origin)(item) && item.contentDescription!.startsWith("Browse on "),
      "the independent second computer market choice");
    await interaction("tap", () => tapNode(otherMarket));
    await waitFor(nodes, items => items.some(item => item.enabled && shows(item, "Refresh Extensions"))
      && items.some(marketTarget(origin)) && items.some(offered) && !items.some(installed) && !items.some(unavailableMarket),
      "the second computer's uninstalled market package", 30_000);
    await tap("Category Productivity");
    await waitFor(nodes, items => items.some(item => shows(item, "Category Productivity") && item.selected === true)
      && items.some(offered) && !items.some(installed), "the selected available package category");
    await screenshot("extensions-market");
    await tap("Show installed Extensions");
    await waitNode(item => shows(item, "All computers"), "the installed computer filters after browsing");
    await filter(first.baseUrl, true);
    await waitFor(nodes, items => !items.some(offered) && !items.some(installed)
      && items.some(item => shows(item, "Browse available Extensions")), "the original installed computer filter after independent browsing");
    await filter();
    await filter(origin);
    await tap("Browse available Extensions");
    await waitFor(nodes, items => items.some(marketTarget(origin)) && items.some(offered) && !items.some(installed)
      && !items.some(unavailableMarket), "the second computer's market through its installed filter", 30_000);
    await tap("Show installed Extensions");
    await waitFor(nodes, items => items.some(installed) && !items.some(offered), "the original installed package without market offers");
    await second.verifyMarket();
    const row = await waitNode(item => installed(item) && item.contentDescription === original.contentDescription
      && item.resourceId === original.resourceId, "the second computer's original package action");
    await interaction("tap", () => tapNode(row));
    const management = new AndroidScreen();
    await waitFor(() => management.refresh(), items => items.some(item => item.clickable && shows(item, "Back to Extensions"))
      && items.some(item => shows(item, extension))
      && items.some(item => item.text?.includes(" · " + origin + " · ") === true),
    "the original computer and package in the detail header", 25_000);
    const remove = (item: AndroidUiNode) => item.clickable && shows(item, "Remove package");
    await management.scroll(remove, "management actions for the installed package", "later", undefined, true);
    await management.wait(item => item.enabled && remove(item), "the original computer's enabled removal action");
    await screenshot("extension-source");
    await completeStep();

    await beginStep("consent-to-task-diagnostics");
    await tap("Back to Extensions");
    await tap("Back");
    await openFixtureTask(title);
    const editable = (item: AndroidUiNode) => item.enabled && item.className === "android.widget.EditText";
    const editor = await waitFor(async () => {
      const items = await nodes();
      if (!items.some(item => item.resourceId?.endsWith("task.header.title") && shows(item, title))) return;
      const controls = items.find(item => item.resourceId?.endsWith("task.controls-viewport"));
      if (!controls) return;
      const candidates = items.filter(item => editable(item) && item.bounds.y1 >= controls.bounds.y1
        && item.bounds.y2 <= controls.bounds.y2 && item.bounds.y2 - item.bounds.y1 >= 64);
      return candidates.length === 1 ? candidates[0] : undefined;
    }, item => item !== undefined, "the native editor in the original diagnostic task", 25_000);
    await second.arm();
    await interaction("tap", () => tapNode(editor!));
    await waitFor(androidKeyboardVisible, Boolean, "the keyboard in the original diagnostic task");
    await interaction("text-entry", () => adb("shell", "input", "text", "'" + diagnosticsPrompt.replaceAll(" ", "%s") + "'"));
    await waitNode(item => editable(item) && shows(item, diagnosticsPrompt), "the exact diagnostic prompt in the native editor");
    if (await androidKeyboardVisible()) await interaction("system-back", () => adb("shell", "input", "keyevent", "KEYCODE_BACK"));
    await tap("Send");
    await second.verifyPrompt();
    await second.verifyRequest();
    const requestCard = new AndroidScreen();
    await requestCard.wait(item => shows(item, diagnosticsPurpose), "the original Pi diagnostic request", 45_000);
    await requestCard.wait(item => item.checked === true && shows(item, "Stop recording automatically after 24 hours"),
      "automatic stop selected on the original request");
    await requestCard.tap("Enable recording");
    const consentCard = new AndroidScreen();
    await consentCard.wait(item => item.enabled && shows(item, "Share diagnostics"), "separate consent after enabling recording");
    await consentCard.wait(item => shows(item, "Since recording started"), "the current recording scope");
    await consentCard.wait(item => /^About [1-9][0-9]* KB$/u.test(item.text ?? ""), "the nonempty redacted journal estimate");
    await second.verifyRecording();
    await screenshot("diagnostics-recording");
    await tap("Share diagnostics");
    const digest = await second.verifyShare();
    await waitFor(nodes, items => !items.some(item => shows(item, "Share diagnostics")), "dismissed original consent card");
    await screenshot("diagnostics-shared");
    console.info(JSON.stringify({ phase: "android-original-diagnostic-attachment", sha256: digest }));
    await completeStep();

    await beginStep("view-plugin-screen");
    // Sharing publishes a second shortcut asynchronously. The screen moves
    // out of its old slot when the card replaces Files in this same header.
    const screenEntry = await waitFor(async () => {
      const items = await nodes();
      const heading = items.find(item => item.resourceId?.endsWith("task.header.title") && shows(item, title));
      if (!heading) return;
      const buttons = items.filter(item => item.enabled && item.clickable
        && item.bounds.x1 >= heading.bounds.x2 && item.bounds.x2 > item.bounds.x1
        && item.bounds.y1 < heading.bounds.y2 && item.bounds.y2 > heading.bounds.y1);
      const screens = buttons.filter(item => shows(item, "Virtual phone"));
      const cards = buttons.filter(item => shows(item, "Open lantern · Play"));
      if (screens.length !== 1 || cards.length !== 1) return;
      const screen = screens[0]!, card = cards[0]!;
      if (card.bounds.x2 <= screen.bounds.x1 || screen.bounds.x2 <= card.bounds.x1) return screen;
    }, Boolean, "the original task header with distinct screen and lantern buttons", 25_000);
    await interaction("tap", () => tapNode(screenEntry!));
    const preview = await waitFor(nodes, items => items.some(item => item.enabled && shows(item, "Control screen"))
      && items.some(item => shows(item, "Display settings")), "the view-only plugin screen");
    expect(preview.some(item => shows(item, "Home") || shows(item, "Type on screen") || shows(item, "Stop controlling"))).toBe(false);
    await second.verifyScreen("occupied");
    await observePluginScreen("plugin-screen-preview");
    await tap("Display settings");
    await tap("60 FPS");
    const frameRate = new AndroidScreen();
    await frameRate.wait(item => item.enabled && shows(item, "Control screen"), "the reopened 60 FPS viewer");
    await frameRate.tap("Display settings");
    await tap("HD", true);
    const decoded = new AndroidScreen();
    await decoded.wait(item => item.enabled && shows(item, "Control screen"), "the decoded AVC stream before granting control");
    await decoded.tap("Control screen");
    await waitNode(item => item.enabled && shows(item, "Stop controlling"), "the explicitly controlled virtual phone");
    await observePluginScreen("plugin-screen-key");
    await tap("Home");
    const delta = await observePluginScreen("plugin-screen-delta");
    await interaction("tap", () => adb("shell", "input", "tap", String(delta.x), String(delta.y)));
    await observePluginScreen("plugin-screen-rotated");
    await tap("Done");
    await waitFor(nodes, items => items.some(item => item.resourceId?.endsWith("task.header.title") && shows(item, title))
      && !items.some(item => shows(item, "Stop controlling") || shows(item, "Display settings")), "the original task after closing the plugin screen");
    await second.verifyScreen("released");
    await completeStep();

    await beginStep("play-plugin-shortcut");
    second.verifyShortcut("ready");
    await playAndroidShortcut(title);
    second.verifyShortcut("closed");
    await completeStep();

    await beginStep("toggle-group-favorite");
    await returnToAndroidTasks();
    await verifyAndroidGroupFavorite(second);
    await completeStep();

    await beginStep("restore-worker-choices");
    await verifyAndroidWorkerChoices(second);
    await completeStep();

    await beginStep("check-project-branches");
    await verifyAndroidProjectBranches(second);
    await completeStep();

    await beginStep("read-task-checkout");
    await verifyAndroidCheckoutFiles(second);
    await completeStep();

    await beginStep("switch-automation-computers");
    await verifyAndroidAutomationSwitch(first, second);
    await completeStep();

    await beginStep("withdraw-account-invitation");
    const labels = await second.prepareInvitations();
    await tap("Open menu");
    await tap("Settings", true);
    await tap("Account sharing", true);
    await tap("Original phone account", true);
    const selected = "Revoke invitation " + labels.selected;
    const retained = "Revoke invitation " + labels.retained;
    const actionable = (label: string) => (item: AndroidUiNode) => item.enabled && item.clickable && shows(item, label)
      && item.bounds.x1 < item.bounds.x2 && item.bounds.y1 < item.bounds.y2;
    const invitations = new AndroidScreen();
    await invitations.scroll(actionable(selected), "selected original invitation", "later", undefined, true);
    await invitations.scroll(actionable(retained), "second original invitation", "later", undefined, true);
    // Both actions must belong to one hierarchy. A previous scroll can leave
    // a valid-looking tap coordinate over a different account action.
    const revoke = await waitFor(async () => {
      const items = await nodes();
      const [target, duplicate] = items.filter(actionable(selected));
      const [other, duplicateOther] = items.filter(actionable(retained));
      if (!target || !other || duplicate || duplicateOther) return;
      if (target.bounds.y2 <= other.bounds.y1 || other.bounds.y2 <= target.bounds.y1) return target;
    }, item => item !== undefined, "two distinct, enabled invitation buttons on the same screen", 25_000);
    await screenshot("account-invitations");
    await interaction("tap", () => tapNode(revoke!));
    const confirm = await scrollToNode(actionable("Confirm"), "confirm the selected invitation", "earlier");
    await interaction("tap", () => tapNode(confirm));
    await second.verifyInvitations();
    await scrollToNode(actionable(retained), "untouched original invitation", "later", undefined, true);
    await waitFor(async () => {
      const items = await nodes();
      return !items.some(item => shows(item, selected)) && items.filter(actionable(retained)).length === 1
        && items.some(item => shows(item, "Change confirmed."));
    }, Boolean, "selected invitation retired with confirmation and the original remaining action together");
    await screenshot("account-withdrawn");
    await completeStep();

    await beginStep("read-account-member-note");
    const { memberLabel } = await second.addNotedMember();
    const refresh = await scrollToNode(actionable("Refresh"), "the original account refresh", "earlier");
    await interaction("tap", () => tapNode(refresh));
    await scrollToNode(actionable("Remove Team A"), "original member removal control", "later");
    await waitFor(nodes, items => items.some(item => shows(item, memberLabel)) && items.some(actionable("Pause Team A"))
      && items.some(actionable("Remove Team A")), "the private note and original name next to both member actions");
    await screenshot("account-member-note");
    await completeStep();
  } finally {
    try { if (reversed) await adb("reverse", "--remove", port); }
    finally { await second.close(); }
  }
}

async function observeDiagramNode(name: "diagram-original" | "diagram-zoomed" | "diagram-restored",
  matches: (width: number, height: number) => boolean) {
  const sharp = createRequire(new URL("../../orchestrator/package.json", import.meta.url))("sharp");
  const observed = await waitFor(async () => {
    const frame = await screenshot(name);
    const png = await readFile(join(dirname(apkPath!), "ui-evidence", frame.file));
    const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
    const pixels: Buffer = await sharp(png, { limitInputPixels: 16_777_216 }).removeAlpha().toColourspace("srgb").raw().toBuffer();
    if (pixels.length !== width * height * 3) throw new Error("Missing the native screenshot RGB channels.");
    // The test document gives its middle Mermaid node a unique fill. Ignore
    // background, source text and icons by checking both extent and density.
    let left = width, right = -1, top = height, bottom = -1, total = 0;
    for (let point = width * Math.floor(height * 0.2); point < width * Math.floor(height * 0.9); point++) {
      const offset = point * 3;
      if (Math.abs(pixels[offset]! - 23) > 15 || Math.abs(pixels[offset + 1]! - 107) > 15
        || Math.abs(pixels[offset + 2]! - 204) > 15) continue;
      const x = point % width, y = Math.floor(point / width);
      left = Math.min(left, x); right = Math.max(right, x);
      top = Math.min(top, y); bottom = Math.max(bottom, y);
      total++;
    }
    const across = right - left + 1, down = bottom - top + 1;
    if (across < width * 0.1 || down < width * 0.06 || left >= width / 2 || right <= width / 2
      || total < across * down * 0.70 || !matches(across, down)) return;
    return { left, top, across, down, total, sha256: frame.sha256 };
  }, value => value !== undefined, "painted center of the original Mermaid diagram for " + name, 15_000);
  if (!observed) throw new Error("Missing the original diagram in the native WebView.");
  console.info(JSON.stringify({ phase: name, ...observed }));
  return observed;
}

async function verifyAndroidDiagramPinch() {
  if (!readerInstalled) throw new Error("The isolated AVD requires the signed diagram gesture test APK.");
  await tap("Preview file zoom.mmd");
  await waitNode(node => node.enabled && node.clickable && shows(node, "Share zoom.mmd"), "the original Workspace diagram");
  const initial = await observeDiagramNode("diagram-original", () => true);
  await interaction("pinch", async () => {
    const result = await adb("shell", "am", "instrument", "-w", "-r",
      "-e", "left", String(initial.left), "-e", "top", String(initial.top),
      "-e", "width", String(initial.across), "-e", "height", String(initial.down), readerPackage + "/.DiagramPinch");
    expect(result).toMatch(/^INSTRUMENTATION_RESULT: diagramPinch=true\r?$/mu);
    expect(result).toMatch(/^INSTRUMENTATION_CODE: -1\r?$/mu);
  });
  const zoomed = await observeDiagramNode("diagram-zoomed", (width, height) =>
    width > initial.across * 1.4 && height > initial.down * 1.4);
  expect(zoomed.total).toBeGreaterThan(initial.total * 1.8);
  await tap("Source");
  await waitNode(node => node.text === "flowchart LR", "the original Mermaid source line");
  await screenshot("diagram-source");
  await tap("Rendered");
  await observeDiagramNode("diagram-restored", (width, height) =>
    Math.abs(width - initial.across) <= 2 && Math.abs(height - initial.down) <= 2);
  await tap("Back to Files");
}

async function playAndroidShortcut(title: string): Promise<void> {
  const header = (item: AndroidUiNode) => item.enabled && item.clickable && shows(item, "Open lantern · Play");
  const task = (item: AndroidUiNode) => !!item.resourceId?.endsWith("task.header.title") && shows(item, title);
  const showTask = () => waitFor(nodes, items => items.some(task) && items.some(header)
    && !items.some(item => shows(item, "Minimize")), "the original task and its lantern shortcut", 25_000);
  const open = async () => {
    const items = await showTask();
    await interaction("tap", () => tapNode(items.find(header)!));
  };
  await open();
  await waitFor(nodes, items => items.some(item => shows(item, "Glow 1"))
    && items.some(item => shows(item, "Tap the lantern to change its colour."))
    && items.some(item => item.enabled && shows(item, "Start")), "the installed card's English guide");
  await screenshot("shortcut-guide");
  await tap("Start");
  await assertAndroidWebViewText("Blue lantern", "shortcut-blue");
  await interaction("tap", async () => {
    const items = await nodes();
    const key = items.find(item => item.enabled && shows(item, "Blue lantern"));
    if (key) return tapNode(key);
    // Some WebViews expose only the native toolbar to UiAutomation. Confirm
    // both adjacent words below it in the same frame before touching them.
    const toolbar = items.find(item => item.enabled && shows(item, "Minimize"));
    if (!toolbar) throw new Error("Missing the active shortcut toolbar.");
    const frame = await screenshot("shortcut-blue");
    const words = readAndroidOcrWords(await readAndroidScreenshotText(frame.file, true));
    const hits = words.filter(word => word.text === "blue" && word.y > toolbar.bounds.y2).filter(word =>
      words.some(next => next.text === "lantern" && next.x >= word.x + word.w && next.x < word.x + word.w + word.h
        && Math.abs(next.y - word.y) < word.h / 2));
    if (hits.length !== 1) throw new Error("Expected one rendered blue lantern below the shortcut toolbar.");
    const hit = hits[0]!;
    await adb("shell", "input", "tap", String(Math.round(hit.x + hit.w / 2)), String(Math.round(hit.y + hit.h / 2)));
  });
  await assertAndroidWebViewText("Gold lantern", "shortcut-gold", "Blue lantern");
  await tap("Minimize");
  await showTask();
  await waitFor(nodes, items => ["Resume Play", "End preview"].every(label =>
    items.some(item => item.enabled && item.clickable && shows(item, label))), "both minimized shortcut controls");
  await screenshot("shortcut-minimized");
  await open();
  await waitFor(nodes, items => items.some(item => shows(item, "Glow 1"))
    && items.some(item => item.enabled && shows(item, "Guide")) && !items.some(item => shows(item, "Opening plugin preview…")),
    "the first click resumed without a second dispatch");
  await assertAndroidWebViewText("Gold lantern", "shortcut-restored", "Blue lantern");
  await tap("Minimize");
  await showTask();
  await tap("Resume Play");
  await waitFor(nodes, items => items.some(item => shows(item, "Glow 1")) && items.some(item => item.enabled && shows(item, "Guide"))
    && !items.some(item => shows(item, "Resume Play") || shows(item, "Opening plugin preview…")), "the same click via the minimized row");
  await assertAndroidWebViewText("Gold lantern", "shortcut-row-restored", "Blue lantern");
  await tap("Guide");
  await tap("Resume");
  const close = await waitFor(async () => {
    const items = await nodes(), minimize = items.find(item => item.enabled && shows(item, "Minimize"));
    return minimize && items.find(item => item.enabled && shows(item, "Close") && item.bounds.x1 >= minimize.bounds.x2
      && item.bounds.y1 < minimize.bounds.y2 && item.bounds.y2 > minimize.bounds.y1);
  }, Boolean, "the native Close beside Minimize");
  await interaction("tap", () => tapNode(close!));
  await showTask();
}

async function observePluginScreen(name: "plugin-screen-preview" | "plugin-screen-key" | "plugin-screen-delta" | "plugin-screen-rotated") {
  const sharp = createRequire(new URL("../../orchestrator/package.json", import.meta.url))("sharp");
  const [red, green, blue] = name === "plugin-screen-delta" ? [36, 93, 173] as const : [219, 114, 48] as const;
  const observed = await waitFor(async () => {
    const frame = await screenshot(name);
    const png = await readFile(join(dirname(apkPath!), "ui-evidence", frame.file));
    const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
    const pixels: Buffer = await sharp(png, { limitInputPixels: 16_777_216 }).removeAlpha().toColourspace("srgb").raw().toBuffer();
    if (pixels.length !== width * height * 3) throw new Error("Missing the native screenshot RGB channels.");
    // Measure the solid device surface in the actual emulator framebuffer.
    // UI text or an isolated icon cannot satisfy the area and rotation checks.
    const matches = (i: number) => Math.abs(pixels[i]! - red) <= 18 && Math.abs(pixels[i + 1]! - green) <= 18
      && Math.abs(pixels[i + 2]! - blue) <= 18;
    let total = 0, sumX = 0, sumY = 0;
    for (let point = 0; point < width * height; point++) {
      if (!matches(point * 3)) continue;
      total++;
      sumX += point % width;
      sumY += Math.floor(point / width);
    }
    if (total < width * height * 0.10) return;
    const x = Math.round(sumX / total), y = Math.round(sumY / total);
    if (!matches((y * width + x) * 3)) return;
    let across = 0, down = 0;
    for (let i = 0; i < width; i++) if (matches((y * width + i) * 3)) across++;
    for (let i = 0; i < height; i++) if (matches((i * width + x) * 3)) down++;
    const ratio = name === "plugin-screen-rotated" ? 24 / 32 : 32 / 24;
    if (!down || Math.abs(across / down - ratio) > 0.05) return;
    return { x, y, across, down, total, sha256: frame.sha256 };
  }, value => value !== undefined, "original rendered pixels for " + name, 15_000);
  if (!observed) throw new Error("Missing the rendered plugin screen.");
  console.info(JSON.stringify({ phase: name, ...observed }));
  return observed;
}

async function openPairedPiProject(): Promise<AndroidScreen> {
  const view = new AndroidScreen();
  const action = (label: string) => (node: AndroidUiNode) => node.enabled && node.clickable && shows(node, label);
  const selected = (node: AndroidUiNode) => node.selected === true || node.checked === true;
  const entry = await view.wait(item => action("New task")(item) || action("New")(item), "the paired new-task action");
  await interaction("tap", () => tapNode(entry));
  const project = "Project Real Pi E2E workspace";
  if (!selected(await view.wait(action(project), "the original Pi project"))) await view.tap(project);
  await view.wait(item => action(project)(item) && selected(item), "the selected Pi project");
  return view;
}

async function verifyAndroidGroupFavorite(second: Awaited<ReturnType<typeof provisionMobileComputer>>): Promise<void> {
  second.prepareGroupFavorite();
  const view = await openPairedPiProject();
  const action = (label: string) => (node: AndroidUiNode) => node.enabled && node.clickable && shows(node, label);
  const selected = (node: AndroidUiNode) => node.selected === true || node.checked === true;
  const picker = "Model group · Use a specific model";
  const reveal = (label: string) => view.scroll(action(label), label, "later", "newTask.form", true, true);
  await reveal(picker);
  await view.tap(picker);
  const inspect = async (saved: boolean) => {
    const label = (saved ? "Remove favorite" : "Add favorite") + " · Phone review";
    // Closing an alert can return focus to the first field. Short gutter
    // swipes keep the two adjacent choices in view without touching a row.
    // Do not reopen the chooser or change the selection to obtain a match.
    const frames: object[] = [];
    let last: readonly AndroidUiNode[] | undefined;
    try {
      await view.scroll(item => {
        const items = view.current();
        if (!items) return false;
        if (last !== items) {
          last = items;
          const controls = [picker, "Use a specific model", "Phone review", label, "Model"];
          frames.push(items.flatMap(node => {
            const index = controls.findIndex(control => shows(node, control));
            return index < 0 ? [] : [[index, node.bounds.y1, node.bounds.y2, node.enabled, node.clickable, selected(node)]];
          }));
        }
        return groupChoiceFrame(items, "Phone review")?.row === item;
      }, "the full original group and exact choice", "later", "newTask.form", true, true);
    } catch (error) {
      console.info(JSON.stringify({ phase: "android-group-chooser", saved, frames }));
      throw error;
    }
    const bounds = await waitFor(async () => {
      const items = await view.refresh();
      const row = visibleGroupChoice(items, "Phone review");
      const [star, duplicate] = items.filter(action(label));
      if (row && star && !duplicate && selected(star) === saved && star.bounds.y1 < row.bounds.y2 && star.bounds.y2 > row.bounds.y1)
        return row.bounds;
    }, value => !!value, "the original exact choice and " + label);
    if (!bounds) throw new Error("Missing original model group bounds.");
    return bounds;
  };
  const choose = async (label: "Cancel" | "Add favorite" | "Remove favorite", bounds: AndroidUiNode["bounds"]) => {
    const x = String(Math.round((bounds.x1 + bounds.x2) / 2)), y = String(Math.round((bounds.y1 + bounds.y2) / 2));
    await interaction("swipe", () => adb("shell", "input", "swipe", x, y, x, y, "750"));
    const button = (text: string) => (node: AndroidUiNode) => node.enabled && node.clickable
      && node.className === "android.widget.Button" && node.text?.toLowerCase() === text.toLowerCase();
    await waitFor(() => view.refresh(), items => items.some(item => item.text === "Phone review")
      && items.some(button("Cancel")) && items.some(button(label === "Cancel" ? "Add favorite" : label)), "the group favorite alert");
    if (label === "Cancel") await screenshot("group-favorite-menu");
    const choice = await view.wait(button(label), "the group alert action " + label);
    await interaction("tap", () => tapNode(choice));
    if (label !== "Cancel") {
      // The form can reappear while the save still disables the rows. Observe
      // the original store transition before issuing another gesture. The
      // later verification independently rejects any extra write or route change.
      const phase = label === "Add favorite" ? "saved" : "removed";
      await waitFor(async () => second.groupFavoriteCommitted(phase), Boolean,
        "the single paired model group favorite transaction: " + phase, 25_000);
    }
    await waitFor(() => view.refresh(), items => items.some(item =>
      item.resourceId?.endsWith("newTask.form") === true && item.scrollable === true),
      "the original new task form after the group alert", 25_000);
  };
  await choose("Cancel", await inspect(false));
  const afterCancel = await inspect(false);
  second.verifyGroupFavorite("cancelled");
  await choose("Add favorite", afterCancel);
  await inspect(true);
  second.verifyGroupFavorite("saved");
  await screenshot("group-favorite-saved");
  const openControl = async (label: string) => {
    await reveal(label);
    await view.tap(label);
  };
  await openControl("Model");
  await openControl("Show models: Favorites");
  await view.wait(item => action("Show models: Favorites")(item) && selected(item), "the selected model Favorites source");
  await view.scroll(action("Phone review"), "the group in model Favorites", "later", "newTask.form", true, true);
  await waitFor(() => view.refresh(), items => items.filter(action("Phone review")).length === 1
    && items.some(item => action("Phone review")(item) && !selected(item))
    && items.some(item => action("Remove favorite · Phone review")(item) && selected(item))
    && !items.some(action("Use a specific model")), "the saved group outside the group chooser");
  await screenshot("group-favorite-filter");
  await openControl("Model");
  await openControl(picker);
  await choose("Remove favorite", await inspect(true));
  await inspect(false);
  await screenshot("group-favorite-removed");
  await view.scroll(action("Back to Tasks"), "return to paired Home", "earlier", "newTask.form");
  await view.tap("Back to Tasks");
  await view.wait(action("Open menu"), "the original paired Home after the model picker");
  second.verifyGroupFavorite("removed");
}

async function verifyAndroidWorkerChoices(second: Awaited<ReturnType<typeof provisionMobileComputer>>): Promise<void> {
  const view = await openPairedPiProject();
  const action = (label: string) => (node: AndroidUiNode) => node.enabled && node.clickable && shows(node, label);
  const open = async (label: string) => {
    await view.scroll(action(label), label, "later", "newTask.form", true);
    await view.tap(label);
  };
  const choose = async (picker: string, value: string) => {
    await view.scroll(action(picker), picker, "later", undefined, true);
    await view.tap(picker);
    await view.scroll(action(value), value, "later", undefined, true);
    await view.tap(value);
  };
  await open("Configure collaboration");
  await view.wait(action("Developer"), "the initial Worker role");
  await choose("Developer", "Reviewer");
  await choose("Model group · Use a specific model", "Phone review");
  await choose("Follow default · Ask before actions", "Ask before actions");
  await view.scroll(action("Confirm"), "save the Worker configuration", "later");
  await view.tap("Confirm");
  const inspect = async (phase: "configured" | "remembered", role: "Developer" | "Reviewer") => {
    await view.wait(action(role), "the " + phase + " Worker role");
    await view.scroll(action("Model group · Phone review"), "the original Worker model group", "later");
    await view.scroll(action("Ask before actions"), "the explicit Worker permission", "later");
    expect(view.current()!.some(action("Follow default · Ask before actions"))).toBe(false);
    await screenshot(phase === "configured" ? "worker-configured" : "worker-remembered");
    second.verifyWorkerPreferences(phase);
    await interaction("system-back", () => adb("shell", "input", "keyevent", "KEYCODE_BACK"));
  };
  await open("Collaboration configured");
  await inspect("configured", "Reviewer");
  await open("Remove configuration");
  await open("Configure collaboration");
  await inspect("remembered", "Developer");
  await view.scroll(action("Back to Tasks"), "return to paired Home", "earlier", "newTask.form");
  await view.tap("Back to Tasks");
  await view.wait(action("Open menu"), "the same paired Home after the Worker settings");
}

async function verifyAndroidCheckoutFiles(second: Awaited<ReturnType<typeof provisionMobileComputer>>): Promise<void> {
  const title = "Checkout files";
  await second.checkTaskFiles("prepare");
  await openFixtureTask(title);
  await waitFor(nodes, items => items.some(item => shows(item, title))
    && items.some(item => item.enabled && item.clickable && shows(item, "Files")), "isolated phone task Files", 25_000);
  await tap("Files");
  const row = (item: AndroidUiNode, path: string) => item.enabled && item.clickable && item.contentDescription === "Preview file " + path;
  const items = await waitFor(nodes, values => values.some(item => row(item, "checkout-only.txt"))
    && values.some(item => row(item, "notes.txt")), "the active checkout file tree", 25_000);
  expect(items.some(item => row(item, "main-only.txt"))).toBe(false);
  await screenshot("checkout-tree");
  await tap("Preview file notes.txt");
  const preview = await waitFor(nodes, values => values.some(item => shows(item, "Orchid checkout"))
    && values.some(item => item.clickable && shows(item, "Back to Files")), "the checkout copy of notes.txt", 25_000);
  expect(preview.some(item => shows(item, "Project copy"))).toBe(false);
  await screenshot("checkout-notes");
  await tap("Back to Files");
  await tap("Back to Task");
  await waitNode(item => shows(item, title), "the same checkout task");
  await returnToAndroidTasks();
  await second.checkTaskFiles("read");
}


async function verifyAndroidProjectBranches(second: Awaited<ReturnType<typeof provisionMobileComputer>>): Promise<void> {
  await second.checkWorktree("prepare");
  const view = await openPairedPiProject();
  const reveal = async (label: string, checked?: boolean, direction: "earlier" | "later" = "later") => {
    // Saving a source and loading its tracking panel can both move the rows.
    // Scroll by identity only. A visible unchecked row is not an offscreen row.
    const matches = (item: AndroidUiNode) => shows(item, label) && item.bounds.y2 - item.bounds.y1 >= 72
      && (checked === undefined || item.className === "android.widget.CheckBox");
    const ready = (item: AndroidUiNode) => matches(item) && item.enabled && item.clickable
      && (checked === undefined || (item.checked === true) === checked);
    await view.refresh();
    let previous: AndroidUiNode | undefined = await view.scroll(matches, label, direction, "newTask.form", true, true);
    const stable = await waitFor(async () => {
      const items = await view.refresh();
      const control = items.find(ready);
      const settled = control && previous && ready(previous) && isDeepStrictEqual(previous.bounds, control.bounds)
        && !items.some(item => shows(item, "Checking branch…"));
      previous = control;
      return settled ? control : undefined;
    }, item => item !== undefined, `stable ${label} (checked: ${String(checked)})`, 25_000);
    return stable!;
  };
  const press = async (label: string, checked?: boolean, direction?: "earlier" | "later") => {
    const control = await reveal(label, checked, direction);
    await interaction("tap", () => tapNode(control));
  };
  await press("Switch project branch · main");
  await press("mobile-topic");
  await reveal("Undo switch");
  await screenshot("branch-switched");
  await second.checkWorktree("switched");
  await press("Undo switch");
  await reveal("Switch project branch · main", undefined, "earlier");
  await screenshot("branch-restored");
  await second.checkWorktree("restored");
  const selectProject = async (label: string) => {
    const row = await reveal(label, undefined, "earlier");
    expect(!!(row.selected || row.checked)).toBe(false);
    await interaction("tap", () => tapNode(row));
    await view.wait(item => shows(item, label) && (item.selected === true || item.checked === true), "selected " + label);
  };
  const root = "Project Real Pi E2E workspace", child = "Project Phone child project";
  const checkChoice = async (phase: "child-default" | "root-default" | "child-override") => {
    await reveal("Isolated Worktree", true);
    await reveal("Check out immediately", phase !== "root-default");
    await reveal("Check out on demand", phase === "root-default");
    await screenshot(`branch-${phase}`);
    await second.checkWorktree(phase);
  };
  await selectProject(child);
  await checkChoice("child-default");
  await selectProject(root);
  await checkChoice("root-default");
  await press("Check out immediately", false, "earlier");
  await reveal("Check out immediately", true);
  await selectProject(child);
  await checkChoice("child-override");
  await press("Isolated Worktree", true, "earlier");
  await reveal("Isolated Worktree", false, "earlier");
  await selectProject(root);
  await reveal("Switch project branch · main");
  await press("Isolated Worktree", false, "earlier");
  await reveal("Check out on demand", true);
  const revealText = async (text: string, direction: "earlier" | "later") => {
    const line = () => visibleWorktreeText(view.current() ?? [], text);
    let previous: AndroidUiNode | undefined = await view.scroll(item => item.text === text && item === line(), text, direction, "newTask.form", true, true);
    await waitFor(async () => {
      const current = visibleWorktreeText(await view.refresh(), text);
      const stable = !!current && !!previous && isDeepStrictEqual(previous.bounds, current.bounds);
      previous = current;
      return stable;
    }, stable => stable, "the complete worktree text inside the form: " + text, 25_000);
  };
  await revealText("Start from a fixed commit. The task can request a working directory when it needs one.", "later");
  await assertReadableWords("working directory", "branch-on-demand");
  await press("Check out immediately", false);
  await reveal("Check out immediately", true);
  await press("mobile-topic", false);
  await reveal("mobile-topic", true);
  await screenshot("branch-source");
  await second.checkWorktree("source");
  const status = (behind: number) => `Ahead 0 · Behind ${behind} · Changed files 0`;
  await revealText(status(1), "earlier");
  await press("Sync branch");
  await view.wait(item => shows(item, "Commits synced · 1"), "the completed phone branch sync");
  await revealText(status(0), "earlier");
  await assertReadableWords("changed files", "branch-synced");
  await second.checkWorktree("synced");
  await press("Default source", false);
  await reveal("Default source", true);
  await press("Isolated Worktree", true, "earlier");
  await reveal("Isolated Worktree", false, "earlier");
  await second.checkWorktree("reset");
  await press("Back to Tasks", undefined, "earlier");
  await view.wait(item => item.enabled && shows(item, "Open menu"), "the same paired Home after Worktree review");
}

async function verifyAndroidAutomationSwitch(first: OrchestratorE2eFixture, second: Awaited<ReturnType<typeof provisionMobileComputer>>) {
  const { original, paired } = second.prepareAutomationSwitch(first);
  const view = new AndroidScreen();
  const choice = (label: string, selected: boolean) => (node: AndroidUiNode) =>
    node.enabled && node.clickable && shows(node, label) && !!node.selected === selected;
  const name = (node: AndroidUiNode) => node.className === "android.widget.EditText" && node.contentDescription === "Automation name";
  await view.tap("Open menu");
  await view.tap("Automations", true);
  await view.wait(node => shows(node, "New") && node.enabled && node.clickable, "the second computer's Automations list");
  await view.tap("New");
  await view.tap("PR gatekeeper", true);
  await view.wait(node => shows(node, "Unsaved changes"), "the paired Automation template");
  await view.scroll(choice(paired, true), "the currently active computer");
  second.verifyAutomationSwitch("paired");
  for (const [phase, label] of [["original", original], ["returned", paired]] as const) {
    const target = await view.scroll(choice(label, false), "the other Automation computer", "later", undefined, true);
    await interaction("tap", () => tapNode(target));
    // The target may be off-screen upon reopening the editor. Its enabled
    // controls must belong to a fresh, successful schedule list response.
    await view.wait(node => shows(node, "PR gatekeeper") && node.clickable && node.enabled, "the adopted Automation editor");
    await view.scroll(choice(label, true), "the selected destination", "later", undefined, true);
    const field = await view.scroll(name, "the retained Automation draft", "later", undefined, true);
    expect(field.text).toBe("PR gatekeeper");
    second.verifyAutomationSwitch(phase);
    await screenshot(phase === "original" ? "automation-original" : "automation-returned");
  }
  await interaction("system-back", () => adb("shell", "input", "keyevent", "KEYCODE_BACK"));
  await view.wait(node => shows(node, "Discard Automation draft?"), "discard after changing computers");
  const discard = await view.wait(node => node.enabled && node.clickable && node.className === "android.widget.Button"
    && node.text?.toLowerCase() === "discard", "discard the paired draft");
  await interaction("tap", () => tapNode(discard));
  await view.wait(node => shows(node, "New") && node.enabled && node.clickable, "the second list after discarding the draft");
  await view.tap("Back");
  await view.wait(node => shows(node, "Open menu"), "Home after switching the draft twice");
  second.verifyAutomationSwitch("discarded");
}

async function returnToAndroidTasks(): Promise<AndroidScreen> {
  const view = new AndroidScreen();
  if ((await view.refresh()).some(item => item.enabled && item.clickable && shows(item, "Back to Tasks"))) {
    await view.tap("Back to Tasks", true);
  }
  await view.wait(item => item.enabled && item.clickable && shows(item, "Create Partner or group"), "the paired Android Home");
  return view;
}

async function stopAndroidApplication(): Promise<void> {
  await interaction("force-stop", () => adb("shell", "am", "force-stop", packageName));
  expect((await adb("shell", "pidof", packageName)).trim()).toBe("");
}

async function connectSavedAndroidNode(): Promise<void> {
  const origin = fixture!.baseUrl;
  await launch();
  try {
    // The WebView also renders a non-interactive "Saved nodes" heading.
    // Only switch tabs again if two fresh trees still show Nearby.
    const savedTab = (item: AndroidUiNode) => item.enabled && item.clickable && shows(item, "Saved nodes");
    const tab = await waitNode(savedTab, "the active Saved nodes switch");
    await interaction("tap", () => tapNode(tab));
    let nearbyBounds: string | undefined;
    let retapped = false;
    const savedNodes = new AndroidScreen();
    await waitFor(async () => {
      const tree = await savedNodes.refresh();
      if (tree.some(item => shows(item, "Recheck"))) return true;
      const saved = tree.find(savedTab);
      const bounds = saved && tree.some(item => shows(item, "Nearby Joko nodes")) ? JSON.stringify(saved.bounds) : undefined;
      if (saved && bounds && nearbyBounds === bounds && !retapped) {
        retapped = true;
        await interaction("tap", () => tapNode(saved));
      }
      nearbyBounds = bounds;
      return false;
    }, Boolean, "the saved connection panel after restart", 25_000);
    // Before the second pairing there is only one saved profile. Verify it
    // before ever sending a connect action. Never retry that action.
    await savedNodes.scroll(item => shows(item, origin), "the original saved node address");
    const connect = (item: AndroidUiNode) => item.enabled && item.clickable && shows(item, "Connect");
    await savedNodes.scroll(connect, "the saved profile's enabled Connect button", "later", undefined, true);
    const buttons = (await nodes()).filter(connect);
    expect(buttons).toHaveLength(1);
    await interaction("tap", () => tapNode(buttons[0]!));
  } catch (error) {
    await screenshot("saved-node-error").catch(() => undefined);
    throw error;
  }
}

async function tapAndroidPdfControl(mode: "pdf-field" | "pdf-open"): Promise<void> {
  // Keep the accessibility connection alive until the WebView publishes the
  // secure input and its submit button together. Re-read after the IME moves.
  const report = await adb("shell", "am", "instrument", "-w", "-r", "-e", "mode", mode, readerPackage + "/.TerminalReader");
  await adb("shell", "input", "tap", ...protectedPdfControl(report, mode));
}

async function verifyAndroidProtectedPdf(current: OrchestratorE2eFixture, sessionId: string): Promise<void> {
  await beginStep("unlock-protected-workspace-pdf");
  const home = await returnToAndroidTasks();
  await openFixtureTask(taskName, true, home).catch(async error => {
    await screenshot("pdf-task-list-error").catch(() => undefined);
    throw error;
  });
  await waitFor(nodes, items => items.some(item => shows(item, taskName))
    && items.some(node => node.enabled && node.clickable && shows(node, "Files")), "original task Files authority", 25_000);
  const openOriginalPath = async () => {
    await tap("Files");
    const preview = (item: AndroidUiNode) => item.enabled && item.clickable
      && item.contentDescription === `Preview file ${protectedPdfName}`
      && item.bounds.x2 > item.bounds.x1 && item.bounds.y2 > item.bounds.y1;
    // File metadata and thumbnails can move rows after the first hierarchy.
    // Send a single tap only when the original file has settled in the list.
    const first = await scrollToNode(preview, "the original PDF path", "later", undefined, true);
    let bounds = JSON.stringify(first.bounds);
    const ready = await waitFor(async () => {
      const row = (await nodes()).find(preview);
      const currentBounds = row ? JSON.stringify(row.bounds) : "";
      const stable = row && bounds === currentBounds;
      bounds = currentBounds;
      return stable ? row : undefined;
    }, row => row !== undefined, "the stable original PDF file row", 25_000);
    if (!ready) throw new Error("Missing original PDF row.");
    await interaction("tap", () => tapNode(ready));
    await waitNode(item => item.enabled && item.clickable && shows(item, `Share ${protectedPdfName}`),
      "the PDF viewer for the exact Workspace file");
  };
  try {
    await openOriginalPath();
  } catch (error) {
    await screenshot("protected-pdf-entry-error").catch(() => undefined);
    throw error;
  }
  const enterPassword = async (value: "incorrect-reader-code" | "reader-demo") => {
    await interaction("text-entry", async () => {
      try {
        if (readerInstalled) await tapAndroidPdfControl("pdf-field");
        else await tapNode(await waitNode(node => node.enabled && node.password === true && node.className === "android.widget.EditText",
          "the Workspace PDF secure password field"));
      } catch (error) {
        if (value === "incorrect-reader-code") await screenshot("protected-pdf-entry-error").catch(() => undefined);
        throw error;
      }
      await adb("shell", "input", "text", value);
    });
    if (readerInstalled) await interaction("tap", () => tapAndroidPdfControl("pdf-open"));
    else await tap("Open");
  };
  await enterPassword("incorrect-reader-code");
  await assertAndroidWebViewText("Incorrect password. Try again.", "protected-pdf-rejected-password");
  await enterPassword("reader-demo");
  await assertAndroidWebViewText("Quartz River", "protected-pdf-open");
  await tap("Show file details");
  await waitNode(item => item.enabled && item.clickable && shows(item, "Hide file details"), "expanded Workspace details");
  const title = await waitNode(item => item.text === protectedPdfName, "the full encrypted PDF name in the current preview");
  const share = await waitNode(item => item.clickable && shows(item, `Share ${protectedPdfName}`), "the original PDF Share action");
  const { x1, x2, y1, y2 } = title.bounds;
  expect(y2).toBeGreaterThan(y1);
  expect(x2 - x1).toBeGreaterThan(3 * (y2 - y1));
  expect(y2).toBeLessThanOrEqual(share.bounds.y1);
  console.info(JSON.stringify({ phase: "protected-pdf-header", title: title.bounds, share: share.bounds }));
  await assertAndroidWebViewText("Quartz River", "protected-pdf-details");
  await tap("Hide file details");
  await waitNode(item => item.enabled && item.clickable && shows(item, "Show file details"), "collapsed Workspace details");
  await completeStep();

  await beginStep("share-protected-workspace-pdf");
  const originalRuns = current.application.store.listRuns({ sessionId }).map(run => run.descriptor.id);
  await tap(`Share ${protectedPdfName}`);
  await waitFor(() => nativeHierarchy(), items => items.some(node =>
    (node.packageName === "com.android.intentresolver" || node.packageName === "com.google.android.intentresolver")
    && shows(node, protectedPdfName)), "the original encrypted PDF in Android's system share sheet", 30_000);
  await screenshot("protected-pdf-system-share");
  await interaction("system-back", () => adb("shell", "input", "keyevent", "KEYCODE_BACK"));
  const back = await waitNode(node => node.enabled && node.clickable
    && ["Back to Files", "Back to Task", "Back to Tasks"].some(label => shows(node, label)), "the paired task or its Files after cancelling share");
  if (shows(back, "Back to Files")) await tap("Back to Files");
  if (!shows(back, "Back to Tasks")) await tap("Back to Task");
  await waitFor(nodes, items => items.some(node => shows(node, taskName)) && items.some(node => shows(node, "Back to Tasks")),
    "the same task after closing the Android share sheet", 20_000);
  expect(current.application.store.listRuns({ sessionId }).map(run => run.descriptor.id)).toEqual(originalRuns);
  await completeStep();

  await beginStep("reopen-revised-workspace-pdf");
  const file = join(current.workspaceDirectory, protectedPdfName);
  const originalSha256 = await digest(file);
  expect(originalSha256).toBe(await digest(fileURLToPath(new URL(`../../mobile/fixtures/${protectedPdfName}`, import.meta.url))));
  const revised = nativeWorkspacePdf("changed");
  await writeFile(file, revised);
  const revisedSha256 = await digest(file);
  expect(revisedSha256).not.toBe(originalSha256);
  expect(revisedSha256).toBe(createHash("sha256").update(revised).digest("hex"));
  evidence!.workspacePdf = { name: protectedPdfName, originalSha256, revisedSha256 };
  await openOriginalPath();
  await assertAndroidWebViewText("Cobalt", "reopened-workspace-pdf", "Quartz River");
  await tap("Back to Files");
  await tap("Back to Task");
  await waitFor(nodes, items => items.some(node => shows(node, taskName)) && items.some(node => shows(node, "Back to Tasks")),
    "the original task after reading the revised PDF", 20_000);
  expect(current.application.store.listRuns({ sessionId }).map(run => run.descriptor.id)).toEqual(originalRuns);
  await completeStep();
}

async function verifyAndroidAcceptedInput(current: OrchestratorE2eFixture, manager: PairedClient, backendId: string, connectionId: string): Promise<void> {
  await beginStep("restore-accepted-input");
  const recoveryTitle = "Accepted input recovery";
  const recoveryTask = sessionIdFrom(await submit(manager.clients.operation, manager.connectionId,
    createSessionMutation({ backendId, targetId: current.targetId(backendId), displayName: recoveryTitle })));
  const recoveryGeneration = BigInt(current.application.store.getSession(recoveryTask).descriptor.binding.generation);
  const priorRun = queueRunIdFrom(await submit(manager.clients.operation, manager.connectionId,
    sendInputMutation(recoveryTask, recoveryGeneration, recoverySeed)));
  await waitFor(() => manager.clients.run.getRun({ runId: priorRun }), result => result.run?.state === RunState.SUCCEEDED, "previous turn in the recovery task");
  const priorDetail = (await manager.clients.event.getSnapshot({ scope: { kind: { case: "session",
    value: { sessionId: recoveryTask, recentTimelineItems: 120 } } } })).snapshot;
  expect(priorDetail?.sessions).toMatchObject([{ sessionId: recoveryTask, ordinaryInputRecovery: true }]);
  expect(priorDetail?.timeline.some(event => event.payload?.kind.case === "messageCompleted"
    && event.payload.kind.value.blocks.some(block => block.content.case === "text" && block.content.value === recoveryPreviousReply))).toBe(true);
  const recoveryQueue = async () => (await manager.clients.queue.getQueueControl({ sessionId: recoveryTask })).queueControl!;
  expect((await submit(manager.clients.operation, manager.connectionId, pauseQueueMutation(await recoveryQueue()))).state).toBe(OperationState.SUCCEEDED);
  const home = await returnToAndroidTasks();
  await openFixtureTask(recoveryTitle, false, home);
  try {
    const conversation = new AndroidScreen();
    await conversation.wait(item => shows(item, recoveryTitle), "the original recovery task after opening the home row");
    await conversation.scroll(item => shows(item, recoveryPreviousReply), "the latest visible reply before staging the native input", "earlier", "task.timeline", true);
  } catch (error) {
    await screenshot("recovery-anchor-error").catch(() => undefined);
    throw error;
  }
  await fill("Task message", recoveryInput);
  await tap("Send");
  const recoveryStore = current.application.store;
  const acceptedRows = () => recoveryStore.listQueueItems({ sessionId: recoveryTask }).filter(item => item.body.text === recoveryInput);
  const admitted = (await waitFor(async () => acceptedRows(), rows => rows.length === 1 && rows[0]?.state === "accepted", "one host admission while the queue is paused"))[0]!;
  expect(recoveryStore.getOperation(admitted.operationId).connectionId).toBe(connectionId);
  const timelineInput = (item: AndroidUiNode) => item.resourceId?.endsWith("message.userBody") === true && shows(item, recoveryInput);
  const persistedReceipt = (item: AndroidUiNode) => item.resourceId?.endsWith("task.pending-send.accepted-receipt") === true && shows(item, "Accepted by Joko");
  // A paused Queue can reduce the list to a single card. Find both parts in
  // the *same* visible list. Avoid Android's edge gesture area and re-read
  // the viewport after each movement, including keyboard/Queue relayouts.
  const seekRecoveryPair = async (after: (item: AndroidUiNode) => boolean, earlier: boolean, label: string,
    verify: (items: readonly AndroidUiNode[]) => boolean) => {
    let moves = 0, repeated = 0, last = "";
    const visible = await waitFor(async () => {
      const current = await nodes();
      const lists = current.filter(item => item.resourceId?.endsWith("task.timeline") && item.enabled
        && item.bounds.x2 > item.bounds.x1 && item.bounds.y2 > item.bounds.y1);
      const list = lists.length === 1 ? lists[0] : undefined;
      if (!list || !current.some(item => shows(item, recoveryTitle))) return undefined;
      const { x1, x2, y1, y2 } = list.bounds;
      const items = current.filter(({ bounds: box }) => Math.min(box.y2, y2) > Math.max(box.y1, y1)
        && Math.min(box.x2, x2) > Math.max(box.x1, x1));
      const input = items.find(timelineInput), target = items.find(after);
      if (input && target) return verify(current) && verify(items) ? items : undefined;
      if (!list.scrollable) return undefined;
      const preceding = items.some(item => shows(item, recoverySeed) || shows(item, recoveryPreviousReply));
      const state = JSON.stringify(items.map(node => [node.resourceId, node.bounds.y1, node.bounds.y2]));
      repeated = last === state ? repeated + 1 : 0;
      last = state;
      if (input || target) earlier = !!target;
      else if (preceding) earlier = false;
      else if (repeated >= 2) { earlier = !earlier; repeated = 0; }
      const inset = input || target ? 0.39 : 0.18;
      const x = Math.round(x1 + (x2 - x1) * [0.14, 0.72, 0.46][moves++ % 3]!);
      const top = Math.round(y1 + (y2 - y1) * inset), bottom = Math.round(y2 - (y2 - y1) * inset);
      const [start, end] = earlier ? [top, bottom] : [bottom, top];
      await interaction("swipe", () => adb("shell", "input", "swipe", String(x), String(start), String(x), String(end), "455"));
      return undefined;
    }, items => items !== undefined, label, 58_000);
    if (!visible) throw new Error("Missing the original recovery pair.");
    return visible;
  };
  const acceptedPosition = async (frame: "persisted-accepted-input" | "recovered-accepted-input"): Promise<void> => {
    const previousReply = (item: AndroidUiNode) => shows(item, recoveryPreviousReply);
    try {
      // The Home tap finishes before the independently loaded Task View mounts.
      await waitFor(nodes, visible => visible.some(item => shows(item, recoveryTitle))
        && visible.some(item => item.resourceId?.endsWith("task.timeline") === true)
        && visible.some(item => previousReply(item) || shows(item, recoverySeed) || timelineInput(item)
          || shows(item, "workspace Diff Produced")), "the loaded original task timeline", 40_000);
      const items = await seekRecoveryPair(persistedReceipt, frame === "recovered-accepted-input",
        "the persistent receipt below the previous turn", visible => visible.filter(timelineInput).length === 1
          && visible.filter(persistedReceipt).length === 1
          && visible.some(item => item.resourceId?.endsWith("task.pending-send") === true));
      const input = items.find(timelineInput)!;
      expect(input.bounds.y1).toBeLessThan(items.find(persistedReceipt)!.bounds.y2);
      await screenshot(frame);
      const original = items.find(previousReply);
      if (original) {
        expect(original.bounds.y1).toBeLessThan(input.bounds.y1);
      } else {
        // A visible Queue can shorten the timeline. Start at the admitted row
        // and reach the original reply by scrolling toward older messages.
        await scrollToNode(previousReply, "the reply before the accepted input", "earlier", "task.timeline");
        await scrollToNode(timelineInput, "the admitted input after its reply", "later", "task.timeline");
      }
    } catch (error) {
      await screenshot(`${frame}-error`).catch(() => undefined);
      const visible = await nodes().catch(() => []);
      const observations = [
        { name: "original-task", match: (item: AndroidUiNode) => shows(item, recoveryTitle) },
        { name: "timeline", match: (item: AndroidUiNode) => item.resourceId?.endsWith("task.timeline") === true },
        { name: "original-preceding-reply", match: previousReply },
        { name: "matching-native-input", match: timelineInput },
        { name: "durable-input-marker", match: persistedReceipt },
        { name: "host-queue", match: (item: AndroidUiNode) => shows(item, "Queue") || shows(item, "Queued 1 · Queued") },
        { name: "offline", match: (item: AndroidUiNode) => shows(item, "This Joko node is offline") }
      ].map(({ name, match }) => ({ name, bounds: visible.filter(match).map(node => ({ ...node.bounds, scrollable: node.scrollable === true })) }));
      console.info(JSON.stringify({ phase: frame, observations, webRtcSignalingRequests: current.webRtcSignalingRequests }));
      throw error;
    }
  };
  await acceptedPosition("persisted-accepted-input");
  await stopAndroidApplication();
  await connectSavedAndroidNode();
  await openFixtureTask(recoveryTitle);
  await acceptedPosition("recovered-accepted-input");
  expect(acceptedRows().map(item => [item.id, item.operationId, item.runId, item.state]))
    .toEqual([[admitted.id, admitted.operationId, admitted.runId, "accepted"]]);
  expect(current.adapter(backendId).sendCalls.some(input => input.text === recoveryInput)).toBe(false);
  await completeStep();

  await beginStep("settle-restored-input");
  expect((await submit(manager.clients.operation, manager.connectionId, resumeQueueMutation(await recoveryQueue()))).state).toBe(OperationState.SUCCEEDED);
  await waitFor(() => manager.clients.run.getRun({ runId: admitted.runId }), result => result.run?.state === RunState.SUCCEEDED, "the same Run after resuming the recovery queue");
  await seekRecoveryPair(item => shows(item, recoveryReply), false,
    "one canonical native input followed by its own reply", items => {
      const inputs = items.filter(timelineInput), replies = items.filter(item => shows(item, recoveryReply));
      return inputs.length === 1 && replies.length === 1 && inputs[0]!.bounds.y1 < replies[0]!.bounds.y1
        && !items.some(item => shows(item, "Accepted by Joko") || item.resourceId?.endsWith("task.pending-send"));
    });
  expect(acceptedRows().map(item => [item.id, item.operationId, item.runId])).toEqual([[admitted.id, admitted.operationId, admitted.runId]]);
  expect(current.adapter(backendId).sendCalls.filter(input => input.text === recoveryInput)).toHaveLength(1);
  await screenshot("recovered-canonical-input");
  await completeStep();
}

async function verifyAndroidAutomationDraft(manager: PairedClient): Promise<void> {
  await beginStep("leave-automation-draft");
  const catalog = async () => {
    const result = await manager.clients.scheduler.listSchedules({});
    expect(result.page?.nextPageToken).toBeFalsy();
    return result.schedules.map(row => [row.scheduleId, row.version]);
  };
  const before = await catalog();
  const view = await returnToAndroidTasks();
  if (readerInstalled) {
    // Compare the same unmoved Home controls against a system dump before using
    // app-only reads. System choosers always require the full system hierarchy.
    const reference = await view.refresh();
    checkMobileHome(reference, await mobileWindow());
    evidence!.appWindow = { matchedHome: true, reads: 0, elapsedMs: 0 };
  }
  await view.tap("Open menu", true);
  await view.tap("Automations", true);
  const open = async () => {
    await view.wait(node => node.enabled && node.clickable && shows(node, "New"), "the online Automations list");
    await view.tap("New");
    await view.wait(node => shows(node, "No unsaved changes"), "a clean Automation editor");
  };
  const back = () => interaction("system-back", () => adb("shell", "input", "keyevent", "KEYCODE_BACK"));
  const confirm = async (label: "Keep editing" | "Discard") => {
    await view.wait(node => shows(node, "Discard Automation draft?"), "Automation draft discard confirmation");
    const button = await view.wait(node => node.enabled && node.clickable && node.className === "android.widget.Button"
      && node.text?.toLowerCase() === label.toLowerCase(), "system alert " + label);
    await screenshot(label === "Keep editing" ? "automation-keep" : "automation-discard");
    await interaction("tap", () => tapNode(button));
  };
  await open();
  await back();
  await open();
  await view.wait(node => shows(node, "PR gatekeeper") && node.enabled && node.clickable, "the PR template");
  await view.tap("PR gatekeeper");
  await view.wait(node => shows(node, "Unsaved changes"), "dirty Automation editor");
  await back();
  await confirm("Keep editing");
  await view.wait(node => shows(node, "Unsaved changes"), "the original unsaved editor after cancelling discard");
  const name = (node: AndroidUiNode) => node.className === "android.widget.EditText" && node.contentDescription === "Automation name";
  expect((await view.scroll(name, "original template name in the editable field", "later")).text).toBe("PR gatekeeper");
  const { bounds } = await view.scroll(node => shows(node, "New Automation"), "the Automation editor header", "earlier");
  const x = String(Math.round((bounds.x1 + bounds.x2) / 2)), y = Math.round((bounds.y1 + bounds.y2) / 2);
  const height = Math.max(...view.current()!.map(node => node.bounds.y2));
  await interaction("swipe", () => adb("shell", "input", "swipe", x, String(y), x, String(Math.round(y + height * 0.38)), "450"));
  await confirm("Discard");
  await open();
  expect((await view.scroll(name, "the fresh Automation name field", "later")).text).not.toBe("PR gatekeeper");
  await view.scroll(node => shows(node, "Close editor") && node.clickable && node.enabled, "the new editor header", "earlier");
  await view.tap("Close editor");
  await view.wait(node => shows(node, "New") && node.enabled && node.clickable, "the Automations list after closing the new draft");
  await view.tap("Back");
  await view.wait(node => shows(node, "Open menu"), "Home after leaving Automations");
  expect(await catalog()).toEqual(before);
  await completeStep();
}

async function verifyAndroidDirectDelivery(current: OrchestratorE2eFixture, manager: PairedClient, backendId: string, connectionId: string) {
  await beginStep("android-background-notification");
  await stopAndroidApplication();
  await connectSavedAndroidNode();
  const store = current.application.store;
  const registration = () => store.findMobilePushRegistrationForConnection(connectionId);
  expect(registration()).toBeUndefined();
  const title = "Delivery on the paired phone";
  const sessionId = sessionIdFrom(await submit(manager.clients.operation, manager.connectionId,
    createSessionMutation({ backendId, targetId: current.targetId(backendId), displayName: title })));
  const settings = async () => {
    await tap("Open menu", true);
    await tap("Settings", true);
  };
  const toggle = "Notify me about tasks and groups";
  // Follow the settings list through the gutter, outside the wallpaper sliders.
  // Two overlapping short gestures cover approximately one viewport.
  const reveal = (match: (node: AndroidUiNode) => boolean, description: string, direction: "earlier" | "later") =>
    scrollToNode(match, description, direction, "settings.main", true, true, 14);
  const option = (label: "auto" | "on" | "off") => (item: AndroidUiNode) =>
    item.enabled && item.clickable && item.resourceId?.endsWith("settings.notifications." + label) === true;
  const choose = async (label: "auto" | "on" | "off", direction: "earlier" | "later" = "later") => {
    const mode = await reveal(option(label), "the Android background mode " + label, direction);
    await interaction("tap", () => tapNode(mode));
    await waitNode(item => option(label)(item) && item.selected === true, "the selected Android background mode " + label);
    console.info(JSON.stringify({ phase: "android-background-mode", mode: label, selected: true }));
  };
  await settings();
  await choose("on");
  const input = await reveal(item => item.enabled && shows(item, toggle) && item.clickable,
    "explicit opt-in to notifications", "earlier");
  await interaction("tap", () => tapNode(input));
  const allow = await waitFor(async () => (await nativeHierarchy()).find(item =>
    (item.packageName === "com.android.permissioncontroller" || item.packageName === "com.google.android.permissioncontroller")
    && item.enabled && item.clickable && item.resourceId?.endsWith("permission_allow_button")),
    item => !!item, "the fresh Android notification permission sheet", 20_000);
  await interaction("tap", () => tapNode(allow!));
  const registered = await waitFor(async () => registration(), row => row?.provider === "android_direct",
    "the exact Android direct registration", 25_000);
  const keys = () => adb("shell", "cmd", "notification", "list");
  const service = (list: string) => list.includes("|" + packageName + "|7928|");
  await waitFor(keys, service, "the ongoing Android connection notification", 15_000);
  const signalsAtStart = current.webRtcSignalingRequests;
  await interaction("system-home", () => adb("shell", "input", "keyevent", "KEYCODE_HOME"));
  await waitFor(nativeHierarchy, items => items.some(item => item.packageName?.includes("launcher"))
    && !items.some(item => item.packageName === packageName), "the launcher before producing the notification", 15_000);
  const generation = BigInt(store.getSession(sessionId).descriptor.binding.generation);
  const run = queueRunIdFrom(await submit(manager.clients.operation, manager.connectionId,
    sendInputMutation(sessionId, generation, nativeHandoffPriorInput)));
  await waitFor(() => manager.clients.run.getRun({ runId: run }), value => value.run?.state === RunState.SUCCEEDED,
    "the original background delivery task");
  const receipts = () => store.listMobilePushDeliveries().filter(item => item.sessionId === sessionId && item.registrationId === registered!.id);
  const receive = async () => {
    const signalsAtCompletion = current.webRtcSignalingRequests;
    const claims = vi.spyOn(store, "claimAndroidNotification");
    try {
      await waitFor(async () => receipts().map(row => row.status), statuses => statuses.includes("delivered"),
        "the Android acknowledgment of this task", 40_000);
      return receipts();
    } finally {
      const deliveries = store.listMobilePushDeliveries().filter(item => item.registrationId === registered!.id);
      const reads = claims.mock.calls.filter(([id]) => id === registered!.id);
      claims.mockRestore();
      console.info(JSON.stringify({ phase: "android-direct-delivery", reads: reads.length,
        signalingBeforeCompletion: signalsAtCompletion - signalsAtStart,
        signalingWhileWaiting: current.webRtcSignalingRequests - signalsAtCompletion,
        acknowledged: reads.filter(([, receipt]) => !!receipt).length, registrationCurrent: registration()?.id === registered!.id,
        service: service(await keys()), pending: deliveries.filter(row => row.status === "pending").length,
        dispatching: deliveries.filter(row => row.status === "dispatching").length,
        original: receipts().map(({ status, attempts }) => ({ status, attempts })) }));
    }
  };
  const received = await receive();
  expect(received).toMatchObject([{ kind: "done", outcomeCode: "ANDROID_ACKNOWLEDGED", attempts: 1 }]);
  const list = await keys();
  expect(service(list)).toBe(true);
  expect(list.split("\n").filter(key => key.includes("|" + packageName + "|") && key.includes("|joko-direct-" + received[0]!.id + "|"))).toHaveLength(1);
  await adb("shell", "cmd", "statusbar", "expand-notifications");
  const banner = await waitFor(async () => (await nativeHierarchy()).find(item =>
    item.packageName === "com.android.systemui" && shows(item, "Task finished")), item => !!item, "the Android task notification", 15_000);
  await screenshot("android-background-notification");
  await interaction("tap", () => tapNode(banner!));
  await waitFor(nodes, items => items.some(node => shows(node, title)) && items.some(node => shows(node, "Back to Tasks"))
    && items.some(node => shows(node, "The obsidian hinge is recorded.")), "the exact task opened from Android notifications", 30_000);
  expect(receipts()).toHaveLength(1);
  await tap("Back to Tasks");
  await settings();
  await reveal(item => option("on")(item) && item.selected === true, "the current listener before stopping it", "later");
  await interaction("system-home", () => adb("shell", "input", "keyevent", "KEYCODE_HOME"));
  await waitFor(nativeHierarchy, items => items.some(item => item.packageName?.includes("launcher"))
    && !items.some(item => item.packageName === packageName), "the launcher before using Stop listening", 15_000);
  expect(service(await keys())).toBe(true);
  await adb("shell", "cmd", "statusbar", "expand-notifications");
  const control = async () => notificationListenerControl(await nativeHierarchy());
  const first = await waitFor(control, item => !!item, "the ongoing Joko listener in the system shade", 15_000);
  if (first?.action === "expand") await interaction("tap", () => tapNode(first.button));
  const stop = await waitFor(control, item => item?.action === "stop", "the Joko Stop listening action", 15_000);
  await screenshot("android-background-stop");
  await interaction("tap", () => tapNode(stop!.button));
  await waitFor(keys, ids => !service(ids), "the listener stopped from the notification shade", 15_000);
  await adb("shell", "cmd", "statusbar", "collapse");
  await launch();
  await waitFor(async () => registration(), row => row === undefined, "retirement of the original direct registration on resume", 25_000);
  const stopped = (item: AndroidUiNode) => option("off")(item) && item.selected === true;
  await reveal(stopped, "Off after the notification shade stop", "later");
  await stopAndroidApplication();
  await connectSavedAndroidNode();
  await settings();
  await reveal(stopped, "the persisted Off choice on the original node", "later");
  expect(service(await keys())).toBe(false);
  expect(registration()).toBeUndefined();
  await screenshot("android-background-reopened");
  await choose("auto", "earlier");
  const next = await waitFor(async () => registration(), row => row?.provider === "android_direct",
    "a new listener on explicit opt-in", 25_000);
  expect(next!.id).not.toBe(registered!.id);
  await waitFor(keys, service, "the explicitly restarted Android connection", 15_000);
  await choose("off");
  await waitFor(keys, ids => !service(ids), "the stopped Android foreground service", 15_000);
  const disable = await reveal(item => item.enabled && shows(item, toggle) && item.clickable,
    "the current notification opt-in after stopping the connection", "earlier");
  await interaction("tap", () => tapNode(disable));
  await waitFor(async () => registration(), row => row === undefined, "the original connection without notification authority", 15_000);
  await completeStep();
}

async function verifyAndroidReadingAppearance(current: OrchestratorE2eFixture, manager: PairedClient, backendId: string): Promise<void> {
  await beginStep("read-over-imported-wallpaper");
  const title = "Original wallpaper reading task";
  const sessionId = sessionIdFrom(await submit(manager.clients.operation, manager.connectionId,
    createSessionMutation({ backendId, targetId: current.targetId(backendId), displayName: title })));
  const generation = BigInt(current.application.store.getSession(sessionId).descriptor.binding.generation);
  const readingRun = queueRunIdFrom(await submit(manager.clients.operation, manager.connectionId,
    sendInputMutation(sessionId, generation, nativeWallpaperPrompt)));
  await waitFor(() => manager.clients.run.getRun({ runId: readingRun }), result => result.run?.state === RunState.SUCCEEDED,
    "the wallpaper reading sample on the same task");
  await returnToAndroidTasks();
  await verifyAndroidWallpaper(title);
  await completeStep();
}

async function verifyAndroidRuntimeHandoff(current: OrchestratorE2eFixture, manager: PairedClient, backendId: string): Promise<void> {
  await beginStep("open-original-runtime-handoff");
  const handoff = await provisionNativeHandoff(current, manager, backendId);
  const home = await returnToAndroidTasks();
  await openFixtureTask(nativeHandoffTaskTitle, false, home);
  const handoffTask = new AndroidScreen();
  await handoffTask.wait(item => shows(item, nativeHandoffTaskTitle), "the original task that owns the handoff");
  await handoffTask.scroll(item => shows(item, nativeHandoffReply), "the original continuation reply", "later", "task.timeline");
  const copy = sessionHandoffDetails("en");
  const handoffToggle = (item: AndroidUiNode, label: string) => item.clickable && item.enabled
    && item.resourceId?.endsWith("task.runtimeHandoff.toggle") === true && shows(item, label);
  const expectedPreview = handoff.preview.replace(/\s+/gu, " ").trim();
  const preview = (item: AndroidUiNode) => [item.text, item.contentDescription]
    .some(text => text?.replace(/\s+/gu, " ").trim().startsWith(expectedPreview.slice(0, 100)));
  // Keep the metrics and toggle together when moving through the original timeline.
  const seek = async (target: (item: AndroidUiNode) => boolean, label: string, direction: "earlier" | "later",
    checkFrame: (items: readonly AndroidUiNode[]) => boolean = () => true, beforeTap?: () => Promise<void>) => {
    const viewport = (item: AndroidUiNode) => item.enabled && item.scrollable && item.resourceId?.endsWith("task.timeline");
    let items = await waitFor(nodes, page => page.some(viewport) || page.some(target), "the original task timeline", 25_000);
    const signature = (page: readonly AndroidUiNode[]) => JSON.stringify(page.map(item =>
      [item.bounds, item.resourceId, item.contentDescription, item.text]));
    const trace = [];
    for (const way of [direction, direction === "earlier" ? "later" : "earlier"]) {
      let stationary = 0;
      for (let attempt = 0; attempt <= 15; attempt += 1) {
        const match = items.find(item => target(item) && item.bounds.y2 > item.bounds.y1 && item.bounds.x2 > item.bounds.x1);
        // UIAutomator keeps the enabled button in the tree even when only
        // two pixels of it are visible above the preview. Keep scrolling
        // until its tap target clears the edge of this AVD's timeline.
        const toggle = match?.resourceId?.endsWith("task.runtimeHandoff.toggle");
        if (match && (!toggle || match.bounds.y2 - match.bounds.y1 >= 64) && checkFrame(items)) {
          if (!toggle) return match;
          // A first native layout can still be moving to the restored tail.
          // Never send a tap to bounds captured before a separate UI dump.
          await beforeTap?.();
          const settled = await nodes();
          const same = settled.find(item => target(item) && JSON.stringify(item.bounds) === JSON.stringify(match.bounds));
          if (same && checkFrame(settled)) return same;
          items = settled;
          continue;
        }
        const timeline = items.find(viewport);
        trace.push({ way, stationary, toggle: items.some(item => item.resourceId?.endsWith("task.runtimeHandoff.toggle")),
          metrics: items.some(item => shows(item, handoff.metrics)), target: !!match, viewport: timeline?.bounds });
        if (!timeline || stationary >= 2 || attempt === 15) break;
        const { x1, x2, y1, y2 } = timeline.bounds;
        const x = Math.round(x1 + (x2 - x1) * (stationary ? 0.18 : 0.028));
        const inset = Math.round((y2 - y1) * (match ? 0.43 : 0.32));
        const [from, to] = way === "earlier" ? [y1 + inset, y2 - inset] : [y2 - inset, y1 + inset];
        // A selectable TextView taller than the viewport reports the same clipped
        // bounds and the same text throughout a scroll. Compare actual frames
        // before treating two identical accessibility dumps as an end stop.
        const before = signature(items);
        const frame = items.some(preview) ? await captureAndroidFrame() : undefined;
        await interaction("swipe", () => adb("shell", "input", "swipe", String(x), String(from), String(x), String(to), "540"));
        items = await nodes();
        const sameTree = before === signature(items);
        const sameFrame = sameTree && (!frame || frame.equals(await captureAndroidFrame()));
        trace.push({ way, sameTree, comparedFrame: sameTree && !!frame, sameFrame });
        stationary = sameFrame ? stationary + 1 : 0;
      }
    }
    console.info(JSON.stringify({ phase: "locate-original-runtime-handoff", label, trace }));
    throw new Error("Could not locate " + label + " in the original task timeline.");
  };
  const view = await seek(item => handoffToggle(item, copy.show), "the original handoff card", "earlier",
    items => items.some(item => shows(item, handoff.metrics)), async () => {
      expect(await nativeHandoffPreviewIsVisible(expectedPreview)).toBe(false);
    }).catch(async error => {
    await screenshot("handoff-surface-error").catch(() => undefined);
    throw error;
  });
  expect(view.enabled).toBe(true);
  await interaction("tap", () => tapNode(view));
  try {
    // Expanding the card can anchor its text in view and move the toggle above the native viewport.
    await waitFor(nodes, items => (items.some(item => handoffToggle(item, copy.hide)) || items.some(preview))
      && !items.some(item => shows(item, copy.loading)),
      "the expanded original handoff read to settle");
    await seek(item => shows(item, copy.consumed), "the consumed handoff status", "earlier");
    await seek(preview, "the preview from the original handoff event", "later");
    await waitFor(() => nativeHandoffPreviewIsVisible(expectedPreview), visible => visible, "the full original preview in the native TextView");
  } catch (error) {
    await screenshot("handoff-expanded-error").catch(() => undefined);
    const observed = await nodes().catch(() => []);
    console.info(JSON.stringify({ phase: "read-original-runtime-handoff", consumed: observed.some(item => shows(item, copy.consumed)),
      preview: observed.some(preview), unavailable: observed.some(item => shows(item, copy.unavailable)) }));
    throw error;
  }
  await screenshot("original-runtime-handoff");
  const hide = await seek(item => handoffToggle(item, copy.hide), "the handoff collapse action", "earlier",
    items => !items.some(item => shows(item, copy.loading)));
  await interaction("tap", () => tapNode(hide));
  await waitFor(nodes, items => items.some(item => handoffToggle(item, copy.show)) && !items.some(preview), "the collapsed original handoff");
  expect(await nativeHandoffPreviewIsVisible(expectedPreview)).toBe(false);
  await completeStep();
}

async function verifyAndroidOfflineCreation(current: OrchestratorE2eFixture, manager: PairedClient, backendId: string,
  projectLabel: string, deviceId: string, connectionId: string, observe: (inspect: (stage: string) => void) => void): Promise<void> {
  await beginStep("restore-offline-task-creation");
  const port = reversedPort!, targetId = current.targetId(backendId);
  const title = "Retained native offline task", text = "Keep the original offline sextant message";
  const task = async () => (await manager.clients.session.listSessions({ targetId })).sessions.filter(item => item.displayName === title);
  const offline = (item: AndroidUiNode) => shows(item, "This Joko node is offline");
  const openEditor = async () => {
    const action = await waitNode(item => item.clickable && item.enabled && (shows(item, "New task") || shows(item, "New")), "the native new-task action");
    await interaction("tap", () => tapNode(action));
  };
  const assertQueued = async () => {
    // Android exposes the section label even when only the bottom of its cancel
    // button is visible. Seek the queued row, never the editable title field.
    const queuedTitle = (item: AndroidUiNode) => item.className !== "android.widget.EditText" && shows(item, title);
    await scrollToNode(queuedTitle, "the original queued task title", "earlier", "newTask.form");
    await waitFor(nodes, items => items.some(item => shows(item, "Queued new tasks"))
      && items.some(queuedTitle) && items.some(item => shows(item, "Waiting for the original node")), "the original queued task in the native editor");
    expect(await task()).toEqual([]);
  };
  await returnToAndroidTasks();
  const reminder = await provisionOfflineTaskRead(current, manager, backendId, connectionId);
  const reminderRow = (item: AndroidUiNode) => item.enabled && item.clickable && shows(item, "Open task " + reminder.title);
  const cancelRead = (item: AndroidUiNode) => item.enabled && item.clickable && shows(item, "Cancel · Mark as read");
  const pendingRead = async () => {
    await waitFor(nodes, items => items.some(offline) && items.filter(reminderRow).length === 1
      && items.filter(cancelRead).length === 1, "the only pending read on the offline task");
    reminder.verifyQueued();
  };
  // Load a full authoritative snapshot including the failed schedule occurrence
  // before cutting transport. Opening the task here could itself mark it read.
  await stopAndroidApplication();
  await connectSavedAndroidNode();
  await waitNode(reminderRow, "the original scheduled task on the saved pairing", 40_000);
  await returnToAndroidTasks();
  reminder.verifyQueued();
  const swipeRead = async () => {
    let previous: string | undefined;
    const row = await waitFor(async () => {
      const current = await nodes(), match = current.filter(reminderRow);
      const bounds = match.length === 1 && current.some(offline) && !current.some(cancelRead) ? match[0]!.bounds : undefined;
      const key = bounds && JSON.stringify(bounds), stable = previous === key;
      previous = key;
      if (!stable || !bounds || bounds.y2 <= bounds.y1 || bounds.x2 <= bounds.x1) return;
      return { bounds, width: Math.max(...current.map(item => item.bounds.x2)) };
    }, value => !!value, "the stable offline row before marking it read");
    const { bounds, width } = row!;
    const start = Math.max(bounds.x1 + 6, Math.round(width * 0.1)), end = Math.round(width * 0.92);
    expect(start).toBeLessThan(bounds.x2);
    expect(end - start).toBeGreaterThan(width * 0.55);
    const y = String(Math.round((bounds.y1 + bounds.y2) / 2));
    await interaction("swipe", () => adb("shell", "input", "swipe", String(start), y, String(end), y, "400"));
    await pendingRead();
    await screenshot("offline-read-queued");
    reminder.arriveWhileOffline();
  };
  // Terminate the app's existing transport before removing the only reverse
  // locator. A surviving WebRTC data channel could otherwise stay online.
  await stopAndroidApplication();
  try {
    await adb("reverse", "--remove", port);
    current.dropPublicConnections();
    await connectSavedAndroidNode();
    await waitNode(offline, "the offline view of the original node", 40_000);
    await swipeRead();
    await openEditor();
    await tap(projectLabel, true);
    await waitNode(item => shows(item, projectLabel) && (item.selected === true || item.checked === true), "the selected original offline project");
    await fill("Task name", title, true);
    const editable = (item: AndroidUiNode) => item.enabled && item.className === "android.widget.EditText";
    const editorLabel = "First message";
    const placeholder = "What should Joko do?";
    try {
      // Android WebView reports the empty editor by its placeholder and clips its bounds at the form edge.
      const editor = await scrollToNode(item => editable(item) && (shows(item, editorLabel) || shows(item, placeholder))
        && item.bounds.y2 - item.bounds.y1 >= 64, "the editable first message", "later", "newTask.form");
      await interaction("tap", () => tapNode(editor));
      await waitFor(androidKeyboardVisible, Boolean, "the Android keyboard for the first message");
      await interaction("text-entry", () => adb("shell", "input", "text", "'" + text.replaceAll(" ", "%s") + "'"));
      await waitNode(item => editable(item) && shows(item, text), "the exact offline first message in the native editor");
    } catch (error) {
      await screenshot("offline-creation-error").catch(() => undefined);
      const visible = await nodes().catch(() => []);
      console.info(JSON.stringify({ phase: "offline-creation-first-message",
        fields: visible.filter(item => editable(item) || shows(item, editorLabel)).map(item => ({
          className: item.className, bounds: item.bounds, label: item.contentDescription,
          hasExpectedText: shows(item, text), textLength: item.text?.length
        })) }));
      throw error;
    }
    if (await androidKeyboardVisible()) await interaction("system-back", () => adb("shell", "input", "keyevent", "KEYCODE_BACK"));
    await waitFor(androidKeyboardVisible, visible => !visible, "the Android keyboard to close before revealing submit");
    const submitTarget = (item: AndroidUiNode) => item.resourceId?.endsWith("newTask.submit") === true;
    const submitButton = await scrollToNode(item => submitTarget(item) && item.enabled && shows(item, "Queue new task"), "the enabled offline submit action", "later", "newTask.form", true)
      .catch(async error => {
        await screenshot("offline-creation-error").catch(() => undefined);
        const visible = await nodes().catch(() => []);
        console.info(JSON.stringify({ phase: "offline-creation-submit", selectedProject: visible.some(item => shows(item, projectLabel) && item.selected),
          submit: visible.filter(submitTarget).map(item => ({ enabled: item.enabled, label: item.contentDescription, bounds: item.bounds })) }));
        throw error;
      });
    await interaction("tap", () => tapNode(submitButton));
    await assertQueued();
    await screenshot("offline-creation-queued");
    await stopAndroidApplication();
    await connectSavedAndroidNode();
    await waitNode(offline, "the cached home for the same saved pairing", 40_000);
    await pendingRead();
    await screenshot("offline-read-reopened");
    await openEditor();
    await assertQueued();
    await screenshot("offline-creation-reopened");
  } finally { await adb("reverse", port, port); }
  await tap("Back to Tasks", true);
  const retry = (await nodes()).find(item => item.clickable && item.enabled && shows(item, "Retry"));
  if (retry) await interaction("tap", () => tapNode(retry));
  const [created] = await waitFor(task, tasks => tasks.length === 1, "the original queued mobile creation", 40_000);
  const store = current.application.store;
  // An input arriving after the creation deadline can also change the next
  // proof's Run inventory. Correlate that Run without replaying or excusing it.
  const createdAt = Date.now(), sessionId = created!.sessionId;
  observe(stage => {
    try {
      const queued = store.listQueueItems({ sessionId });
      const first = queued.filter(row => row.body.text === text && row.operationId.endsWith("-first-input"));
      const samePairing = first.filter(row => {
        const input = store.getOperation(row.operationId);
        const creation = store.getOperation(row.operationId.slice(0, -"-first-input".length));
        return input?.connectionId === connectionId && creation?.connectionId === connectionId
          && input.status === "completed" && creation.status === "completed";
      });
      console.info(JSON.stringify({ phase: "android-offline-creation-observation", stage, elapsedMs: Date.now() - createdAt,
        queued: queued.length, matchingInputs: first.length, confirmedInputs: samePairing.length,
        originalRuns: store.listRuns({ sessionId }).map(run => run.descriptor.id),
        confirmedRuns: samePairing.map(row => row.runId),
        dispatches: current.adapter(backendId).sendCalls.filter(input => input.text === text).length }));
    } catch { console.info(JSON.stringify({ phase: "android-offline-creation-observation", stage, unavailable: true })); }
  });
  const queued = await waitFor(async () => store.listQueueItems({ sessionId }), items => items.length === 1,
    "the first input on the original project");
  const operationId = queued[0]!.operationId;
  expect(queued[0]!.body.text).toBe(text);
  expect(operationId).toMatch(/-first-input$/u);
  const creation = store.getOperation(operationId.slice(0, -"-first-input".length));
  expect(creation).toMatchObject({ status: "completed", connectionId });
  expect(store.getOperation(operationId)).toMatchObject({ status: "completed", connectionId });
  await waitFor(() => manager.clients.run.getRun({ runId: queued[0]!.runId }), result => result.run?.state === RunState.SUCCEEDED,
    "the original first-input Run after native reopen");
  await openFixtureTask(title);
  await scrollToNode(item => shows(item, text), "the original first message in the newly created task", "earlier", "task.timeline");
  expect(await task()).toHaveLength(1);
  expect(store.listConnections().filter(connection => connection.deviceId === deviceId).map(connection => connection.id)).toEqual([connectionId]);
  expect(current.adapter(backendId).sendCalls.filter(input => input.text === text)).toHaveLength(1);
  await reminder.verifyReconnected();
  await screenshot("offline-creation-original-input");
  await completeStep();
}

async function nativeHandoffPreviewIsVisible(expected: string): Promise<boolean> {
  const xml = normalizeNativeXmlAttributes(await adb("exec-out", "uiautomator", "dump", "/dev/tty"));
  const entities: Record<string, string> = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" };
  // Compare the full test fixture in memory. The shared UI tool bounds each returned field to 512 characters.
  for (const [, node] of xml.matchAll(/<node\b([^>]*)>/gu)) {
    if (!node?.includes(`package="${packageName}"`)) continue;
    for (const [, value] of node.matchAll(/\s(?:text|content-desc)="([^"]*)"/gu)) {
      const text = value?.replace(/&(amp|quot|apos|lt|gt|#\d+|#x[\da-f]+);/giu, (reference, key: string) => {
        if (key.startsWith("#x")) return String.fromCodePoint(Number.parseInt(key.slice(2), 16));
        if (key.startsWith("#")) return String.fromCodePoint(Number(key.slice(1)));
        return entities[key] ?? reference;
      });
      if (text?.replace(/\s+/gu, " ").trim() === expected) return true;
    }
  }
  return false;
}

const wallpaperObserver = fileURLToPath(new URL("../../../scripts/ci/native-wallpaper-observation.mjs", import.meta.url));

function runWallpaperObserver(...args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [wallpaperObserver, ...args], { timeout: 15_000, maxBuffer: 16 * 1024, windowsHide: true },
      (error, stdout) => error ? reject(error) : resolve(stdout));
  });
}

async function seedAndroidFixturePhoto(): Promise<void> {
  const source = join(dirname(apkPath!), "wallpaper-source.png");
  const phonePhoto = "/sdcard/Pictures/Joko-Wallpaper-Reading.png";
  await runWallpaperObserver("fixture", source, "bands");
  await adb("shell", "mkdir", "-p", "/sdcard/Pictures");
  await adb("push", source, phonePhoto);
  await adb("shell", "am", "broadcast", "-a", "android.intent.action.MEDIA_SCANNER_SCAN_FILE", "-d", `file://${phonePhoto}`);
}

async function selectAndroidFixturePhoto(): Promise<void> {
  const photo = await waitFor(async () => (await nativeHierarchy()).find(node =>
    /^(?:com\.(?:google\.)?android\.providers\.media\.module|com\.(?:google\.)?android\.photopicker)$/u.test(node.packageName ?? "")
      && node.bounds.x1 < node.bounds.x2 && node.bounds.y1 < node.bounds.y2
      && (/:id\/(?:icon_thumbnail|photo_thumbnail)$/u.test(node.resourceId ?? "")
        || /^(?:Photo taken|Image taken)/iu.test(node.contentDescription ?? ""))),
  node => node !== undefined, "the seeded photo in Android's system picker", 25_000);
  await interaction("tap", () => tapNode(photo!));
}

type NativeGroupFixture = () => ReturnType<typeof provisionNativeGroupPhotos>;

async function openAndroidLocalGroup(connectionProfileId: string, group: { id: string; name: string }): Promise<void> {
  const m = partnerGroupMessages("en");
  await returnToAndroidTasks();
  // The offline creation exercise can leave a cached, disabled roster
  // visible during reconnection. Its nested Text is still enabled on Android.
  const original = `home.partners.group.${connectionProfileId}.${group.id}`;
  let previousBounds: string | undefined, previousState: string | undefined, moreBounds: string | undefined;
  let expanded = false;
  const row = await waitFor(async () => {
    const items = await nodes();
    const matches = items.filter(entry => entry.resourceId === original);
    // Activity can move the group outside the three-item preview as the paired
    // directories arrive. Expand that exact control once, never a similarly named task.
    const more = items.filter(entry => entry.resourceId === "home.partners.showAll" && entry.enabled && entry.clickable);
    const button = !matches.length && !expanded && more.length === 1 ? more[0] : undefined;
    if (button && button.bounds.x2 > button.bounds.x1 && button.bounds.y2 > button.bounds.y1) {
      previousBounds = undefined;
      const bounds = JSON.stringify(button.bounds);
      if (bounds === moreBounds) {
        expanded = true;
        await interaction("tap", () => tapNode(button));
      }
      moreBounds = bounds;
      return undefined;
    }
    moreBounds = undefined;
    const found = matches.length === 1 ? matches[0] : undefined;
    const hasTitle = found && items.some(item => shows(item, group.name)
      && item.bounds.x1 >= found.bounds.x1 && item.bounds.y1 >= found.bounds.y1
      && item.bounds.x2 <= found.bounds.x2 && item.bounds.y2 <= found.bounds.y2);
    const state = JSON.stringify({ phase: "android-home-group", rows: matches.length, expanded,
      enabled: found?.enabled, clickable: found?.clickable, hasTitle, bounds: found?.bounds });
    if (state !== previousState) { console.info(state); previousState = state; }
    if (!found?.enabled || !found.clickable || !hasTitle || found.bounds.x1 >= found.bounds.x2 || found.bounds.y1 >= found.bounds.y2) {
      previousBounds = undefined;
      return undefined;
    }
    const bounds = JSON.stringify(found.bounds);
    const stable = bounds === previousBounds;
    previousBounds = bounds;
    return stable ? found : undefined;
  }, (found) => found !== undefined, `stable Home group row ${group.name}`, 35_000);
  await interaction("tap", () => tapNode(row!));
  await waitFor(nodes, items => items.some(item => item.enabled && item.clickable && shows(item, m.settings))
    && items.some(item => shows(item, group.name)), "the original local group and its settings action", 25_000);
}

async function verifyAndroidGroupPhotos(current: OrchestratorE2eFixture, manager: PairedClient, fixtureGroups: NativeGroupFixture, connectionId: string): Promise<void> {
  const { connection } = await manager.clients.connection.getConnection({ connectionId });
  if (!connection?.connectionProfileId || connection.connectionId !== connectionId) throw new Error("Missing the original phone pairing.");
  const groups = await fixtureGroups();
  const m = partnerGroupMessages("en");
  const runs = () => current.application.store.listRuns({}).map(run => run.descriptor.id).sort();
  const before = runs();
  await seedAndroidFixturePhoto();
  for (const kind of ["local", "network"] as const) {
    const group = groups[kind];
    await beginStep(kind === "local" ? "update-local-group-photo" : "update-network-group-photo");
    expect(await group.summary()).toMatchObject({ name: group.name, supportsGroupAvatar: true });
    if (kind === "local") {
      await openAndroidLocalGroup(connection.connectionProfileId, group);
    } else {
      // The ordinary group settings return through their original group to the Partner directory.
      await tap(m.back);
      await tap(m.back);
      await tap("Group conversations");
      await tap(group.name, true);
    }
    await tap(m.settings, true);
    await tap(m.changeAvatar, true);
    await selectAndroidFixturePhoto();
    const crop = await waitNode(item => item.enabled && item.clickable && item.packageName === packageName
      && (item.resourceId?.endsWith(":id/crop_image_menu_crop") === true || shows(item, "Crop")), "the application's native photo crop action");
    await interaction("tap", () => tapNode(crop));
    const digest = await observeNativeGroupPhoto(group);
    const reset = await waitNode(item => item.enabled && item.clickable && shows(item, m.resetAvatar), "reset for the original group avatar");
    await screenshot(kind === "local" ? "local-group-photo" : "network-group-photo");
    await interaction("tap", () => tapNode(reset));
    await waitFor(group.summary, row => row !== undefined && row.avatarSha256 === undefined, "the original group's reset avatar");
    await waitFor(nodes, items => !items.some(item => shows(item, m.resetAvatar)), "the removal of the native reset action");
    await expect(group.photo(digest)).rejects.toMatchObject({ code: Code.NotFound });
    if (kind === "network") {
      const readRoom = async () => (await manager.clients.partnerNetwork.getPartnerNetwork({ roomId: group.id })).snapshot?.room;
      const revision = (await readRoom())!.revision;
      const press = async (label: string) => {
        const control = await waitNode(item => item.enabled && item.clickable && shows(item, label), label);
        await interaction("tap", () => tapNode(control));
      };
      await press("Invite people");
      await waitNode(item => item.text?.startsWith("Single use, valid until ") === true, "single-use group invitation");
      await press("Copy");
      await waitNode(item => shows(item, "Invitation copied"), "explicit invitation clipboard write");
      await press("Revoke this link");
      await press("Cancel");
      expect((await readRoom())?.revision).toBe(revision);
      await press("Revoke this link");
      await press("Confirm");
      await waitNode(item => shows(item, "Invitation revoked"), "the original invitation revocation receipt");
      expect((await readRoom())?.revision).toBe(revision + 1n);
      const back = () => interaction("system-back", () => adb("shell", "input", "keyevent", "KEYCODE_BACK"));
      await waitNode(item => item.enabled && item.clickable && shows(item, "Back to group"), "the group settings modal");
      await back();
      await waitFor(nodes, items => items.some(item => shows(item, group.name))
        && items.some(item => item.enabled && item.clickable && shows(item, "Back to Group conversations")),
        "the original room after dismissing its settings", 25_000);
      await back();
      await waitFor(nodes, items => items.some(item => item.resourceId === `partnerNetwork.hosted.${group.id}` && item.enabled && item.clickable)
        && items.some(item => item.enabled && item.clickable && shows(item, "Back to Partners")),
        "the hosted group in the conversation list after Android back", 25_000);
      await back();
      await waitNode(item => item.enabled && item.clickable && item.resourceId === "partnerDirectory.back", "the Partner directory");
    }
    expect(runs()).toEqual(before);
    await completeStep();
  }
}

async function verifyAndroidGroupHtml(current: OrchestratorE2eFixture, manager: PairedClient,
  fixtureGroups: NativeGroupFixture, connectionId: string): Promise<void> {
  await beginStep("read-group-html");
  const { connection } = await manager.clients.connection.getConnection({ connectionId });
  if (!connection?.connectionProfileId || connection.connectionId !== connectionId) throw new Error("Missing the original phone pairing.");
  const group = (await fixtureGroups()).local;
  const runs = () => current.application.store.listRuns({}).map(run => run.descriptor.id).sort();
  const before = runs();
  const receipt: NonNullable<AndroidEvidence["groupHtml"]> = { files: [], pixelRequests: 0, sameProcess: false };
  evidence!.groupHtml = receipt;
  const pixels = createServer((_request, response) => { ++receipt.pixelRequests; response.writeHead(204).end(); });
  await new Promise<void>((resolve, reject) => {
    pixels.once("error", reject);
    pixels.listen(0, "127.0.0.1", () => { pixels.removeListener("error", reject); resolve(); });
  });
  let pixelReverse: string | undefined;
  try {
    const address = pixels.address();
    if (!address || typeof address === "string") throw new Error("Missing the local group image observer.");
    const port = "tcp:" + address.port;
    expect(port).not.toBe(reversedPort);
    expect(port).not.toBe("tcp:" + new URL(current.baseUrl).port);
    await adb("reverse", "--no-rebind", port, port);
    pixelReverse = port;
    expect((await adb("reverse", "--list")).split(/\r?\n/u).some(line => line.trim().endsWith(" " + port + " " + port))).toBe(true);
    const { inline, paged, verify } = await provisionNativeGroupHtml(current.baseUrl, manager, group, address.port);
    expect(inline.size).toBeLessThan(1024 * 1024);
    expect(paged.size).toBeGreaterThan(2 * 1024 * 1024);
    receipt.files = [inline, paged].map(({ name, size, sha256Hex }) => ({ name, size, sha256Hex }));

    // The photo proof returns through the directory. After an independent
    // failure the proof runner instead reopens the same saved profile on Home.
    const back = (await nodes()).find(item => item.enabled && item.clickable && item.resourceId === "partnerDirectory.back");
    if (back) await interaction("tap", () => tapNode(back));
    await openAndroidLocalGroup(connection.connectionProfileId, group);
    const open = async (name: string) => {
      // On foregrounding, the message can move as the composer and insets return.
      // Tap the original attachment once, after two native reads agree on its position.
      let previousBounds: string | undefined;
      const attachment = await waitFor(async () => {
        const items = await nodes();
        const matches = items.filter(item => shows(item, name) && item.enabled && item.clickable);
        const row = matches.length === 1 ? matches[0] : undefined;
        if (!row || !items.some(item => shows(item, group.name)) || items.some(item => shows(item, "Rendered"))
          || row.bounds.x1 >= row.bounds.x2 || row.bounds.y1 >= row.bounds.y2) {
          previousBounds = undefined;
          return undefined;
        }
        const bounds = JSON.stringify(row.bounds);
        const stable = bounds === previousBounds;
        previousBounds = bounds;
        return stable ? row : undefined;
      }, item => item !== undefined, "one stable HTML attachment in the original group", 25_000);
      await interaction("tap", () => tapNode(attachment!));
      await waitFor(nodes, items => items.some(item => shows(item, name)) && items.some(item => shows(item, "Rendered"))
        && items.some(item => shows(item, "Source") && item.enabled && item.clickable), "the opened group HTML file", 25_000);
    };
    await open(inline.name);
    await assertGroupHtmlTitle(inline.title, "group-html-inline");
    await tap("Source");
    const source = await waitFor(nodes, items => items.some(item => shows(item, "Copy source") && item.clickable && item.enabled)
      && items.some(item => item.text?.includes("Archive source")), "the original inline group source", 15_000);
    expect(source.some(item => shows(item, "Copy this page"))).toBe(false);
    await tap("Copy source");
    await waitNode(item => shows(item, "Copy source") && item.enabled && item.clickable, "the settled inline copy control");
    await tap("Find");
    await interaction("text-entry", async () => {
      const field = (item: AndroidUiNode) => item.className === "android.widget.EditText" && item.enabled && !item.password
        && item.contentDescription === "Find in file";
      const editor = await waitNode(item => field(item) && (!item.text || item.text === "Find in file"), "the empty source search field");
      await tapNode(editor);
      await adb("shell", "input", "keyevent", "KEYCODE_PASTE");
      const pasted = await waitNode(item => field(item) && !!item.text && item.text !== "Find in file", "the pasted inline source");
      expect(Buffer.byteLength(pasted.text!)).toBe(inline.size);
      receipt.pastedSourceSha256 = createHash("sha256").update(pasted.text!).digest("hex");
      expect(receipt.pastedSourceSha256).toBe(inline.sha256Hex);
    });
    await waitFor(nodes, items => items.some(item => shows(item, "1/1")), "one full-source match", 10_000);
    await screenshot("group-html-pasted");
    if (await androidKeyboardVisible()) await interaction("system-back", () => adb("shell", "input", "keyevent", "KEYCODE_BACK"));
    await tap("Rendered");
    await waitFor(nodes, items => !items.some(item => shows(item, "Find in file")) && items.some(item => shows(item, "Source")),
      "the inline renderer after the paste", 15_000);
    await tap("Close");
    await open(paged.name);
    await assertGroupHtmlTitle(paged.title, "group-html-paged");
    await tap("Source");
    await waitFor(nodes, items => items.some(item => shows(item, "Wrap") && item.enabled)
      && items.some(item => item.text?.includes("Archive source")), "the original HTML source page", 15_000);
    await screenshot("group-html-source");
    await tap("Rendered");
    await assertGroupHtmlTitle(paged.title, "group-html-rendered");

    const pid = (await adb("shell", "pidof", packageName)).trim();
    expect(pid).toMatch(/^\d+$/u);
    await interaction("system-home", () => adb("shell", "input", "keyevent", "KEYCODE_HOME"));
    await waitFor(nativeHierarchy, items => items.some(item => item.packageName?.includes("launcher"))
      && !items.some(item => item.packageName === packageName), "the Android launcher after backgrounding the group viewer", 15_000);
    await launch();
    // Backgrounding retires the private group attachment transport and modal.
    // Open the same file again from the original authenticated message.
    await open(paged.name);
    await assertGroupHtmlTitle(paged.title, "group-html-reopened");
    await tap("Close");
    await waitFor(nodes, items => items.some(item => shows(item, group.name))
      && items.some(item => shows(item, paged.name) && item.clickable && item.enabled), "the original group after closing the file", 15_000);
    expect((await adb("shell", "pidof", packageName)).trim()).toBe(pid);
    receipt.sameProcess = true;
    await verify();
    expect(runs()).toEqual(before);
  } finally {
    try { if (pixelReverse) await adb("reverse", "--remove", pixelReverse); }
    finally { await new Promise<void>(resolve => pixels.close(() => resolve())); }
  }
  expect(receipt.pixelRequests).toBe(0);
  await completeStep();
}

async function captureAndroidWallpaperMotion(): Promise<void> {
  const scale = "transition_animation_scale";
  const read = async () => (await adb("shell", "settings", "get", "global", scale)).trim();
  const write = async (value: string) => {
    if (!ownedAvd || !avd?.startsWith("joko-") || (await adb("emu", "avd", "name")).split(/\r?\n/u)[0]?.trim() !== avd
      || (await adb("shell", "getprop", "ro.kernel.qemu")).trim() !== "1") {
      throw new Error("Missing the isolated Android wallpaper emulator.");
    }
    if (value === "null") await adb("shell", "settings", "delete", "global", scale);
    else await adb("shell", "settings", "put", "global", scale, value);
    expect(await read()).toBe(value);
  };
  const original = await read();
  expect(original).toMatch(/^(?:null|\d+(?:\.\d+)?)$/u);
  try {
    // The test AVD disables animations. Exercise the real Android preference
    // observed by AccessibilityInfo, without changing the saved scene.
    await write("0.0");
    await new Promise(resolve => setTimeout(resolve, 1_000));
    await screenshot("wallpaper-animated");
    await write("1.0");
    await new Promise(resolve => setTimeout(resolve, 1_000));
    await screenshot("wallpaper-motion-start");
    await new Promise(resolve => setTimeout(resolve, 5_000));
    await screenshot("wallpaper-motion-later");
  } finally { await write(original); }
}

async function verifyAndroidWallpaperGallery(settings: AndroidScreen): Promise<void> {
  const control = (key: string) => (node: AndroidUiNode) => node.resourceId?.endsWith("settings.wallpaper." + key) === true;
  const find = (key: string, direction: "earlier" | "later") =>
    settings.scroll(control(key), "wallpaper " + key, direction, undefined, true, true);
  for (const name of ["Ember", "Aurora", "Tide", "Eclipse", "Prism"]) {
    const tile = await find(name.toLowerCase(), "later");
    expect(tile.contentDescription).toBe(name);
    expect(tile.enabled && tile.clickable).toBe(true);
    expect(tile.checked).not.toBe(true);
  }
  const ember = await find("ember", "earlier");
  await interaction("tap", () => tapNode(ember));
  // The preset adds both Animated and the return-to-photo action above the tiles.
  await find("ember", "later");
  await settings.wait(node => control("ember")(node) && node.checked === true && node.enabled, "selected Ember gallery tile");
  await screenshot("wallpaper-ember");

  const mode = async (active: "static" | "dynamic" | "off", next: "mode.dynamic" | "mode.static" | "mode.off" | "custom") => {
    await find("mode." + active, "earlier");
    await settings.wait(node => control("mode." + active)(node) && !node.enabled, "active wallpaper mode " + active);
    await find(next, "earlier");
    const button = await settings.wait(node => control(next)(node) && node.enabled && node.clickable, "available wallpaper action " + next);
    // Saving disables all modes. Inspect the active control again after another action is enabled.
    expect(settings.current()?.find(control("mode." + active))?.enabled).toBe(false);
    if (active === "dynamic") {
      await captureAndroidWallpaperMotion();
      const items = await settings.refresh();
      expect(items.find(control("mode.dynamic"))?.enabled).toBe(false);
      expect(items.find(control(next))?.bounds).toEqual(button.bounds);
    }
    if (next === "mode.off") {
      await screenshot("wallpaper-still-again");
      const paths = ["animated", "motion-start", "motion-later", "still-again"]
        .map(name => join(dirname(apkPath!), "ui-evidence", "wallpaper-" + name + ".png"));
      const motion = JSON.parse(await runWallpaperObserver("motion", ...paths)) as NonNullable<AndroidEvidence["wallpaperMotion"]>;
      evidence!.wallpaperMotion = motion;
      expect(motion.passed, JSON.stringify(motion.frames)).toBe(true);
    }
    await interaction("tap", () => tapNode(button));
  };
  await mode("static", "mode.dynamic");
  await mode("dynamic", "mode.static");
  await mode("static", "mode.off");
  await mode("off", "custom");
  await find("mode.static", "earlier");
  await settings.wait(node => control("mode.static")(node) && !node.enabled, "original static photo after leaving the gallery");
  await find("ember", "later");
  await settings.wait(node => control("ember")(node) && node.enabled && !node.checked, "Ember deselected after returning to the photo");
}

async function verifyAndroidWallpaper(title: string): Promise<void> {
  await seedAndroidFixturePhoto();
  const density = Number((await adb("shell", "wm", "density")).trim().split(/\r?\n/u).at(-1)?.match(/density: (\d+)/iu)?.[1]) / 160;
  expect(density).toBeGreaterThan(0);

  const openSettings = async () => {
    await tap("Open menu", true);
    await tap("Settings", true);
  };
  await openSettings();
  await tap("Choose photo or video", true);
  await selectAndroidFixturePhoto();
  const retained = (node: AndroidUiNode) => node.enabled && node.contentDescription === "Remove"
    && node.resourceId?.endsWith("settings.wallpaper.remove") === true;
  const slider = (node: AndroidUiNode) => node.enabled && node.resourceId?.endsWith("settings.wallpaper.visibility") === true
    && node.bounds.y2 - node.bounds.y1 >= Math.floor(44 * density);
  const captureFailure = async (error: unknown): Promise<never> => {
    await screenshot("wallpaper-surface-error").catch(() => undefined);
    throw error;
  };
  // The file action appears beside the picker after the private copy commits.
  // The gallery below it can push the entire slider outside the accessibility viewport.
  const imported = new AndroidScreen();
  await imported.wait(retained, "the copied system photo in wallpaper settings").catch(captureFailure);
  await verifyAndroidWallpaperGallery(imported).catch(captureFailure);
  await imported.scroll(retained, "the copied photo after switching back from the gallery", "earlier", undefined, true, true).catch(captureFailure);
  await imported.scroll(node => node.enabled && node.clickable && shows(node, "Light appearance"),
    "appearance settings above the gallery", "earlier", undefined, false, true).catch(captureFailure);

  for (const [theme, level, image] of [
    ["light", 12, 12], ["light", 90, 90], ["light", 90, "blurred"], ["light", 90, "sharp"], ["light", 0, 0], ["light", 90, "restored"],
    ["dark", 12, 12], ["dark", 0, 0], ["dark", 90, 90]
  ] as const) {
    const appearance = `${theme === "light" ? "Light" : "Dark"} appearance`;
    await imported.tap(appearance, true);
    const { bounds } = await scrollToNode(slider, "the native wallpaper visibility track", "later", undefined, true, true)
      .catch(captureFailure);
    const inset = 10 * density;
    const x = Math.round(bounds.x1 + inset + (bounds.x2 - bounds.x1 - 2 * inset) * level / 100);
    await interaction("tap", () => adb("shell", "input", "tap", String(x), String(Math.round((bounds.y1 + bounds.y2) / 2))));
    const setting = new AndroidScreen();
    await setting.wait(node => node.text === `${level}%` || node.contentDescription === `${level}%`, "committed wallpaper visibility");
    if (image === "blurred" || image === "sharp") {
      const blur = image === "blurred" ? 20 : 0;
      const track = await setting.scroll(node => node.resourceId?.endsWith("settings.wallpaper.blur") === true
        && node.enabled && node.bounds.y2 - node.bounds.y1 >= Math.floor(44 * density), "the native blur track", "later", undefined, true, true)
        .catch(captureFailure);
      const left = blur ? track.bounds.x2 - inset : track.bounds.x1 + inset;
      await interaction("tap", () => adb("shell", "input", "tap", String(Math.round(left)), String(Math.round((track.bounds.y1 + track.bounds.y2) / 2))));
      await setting.wait(node => shows(node, String(blur)), "committed wallpaper blur " + blur);
    }
    await setting.scroll(retained, "the original photo is retained", "earlier", undefined, true, true).catch(captureFailure);
    // The back button is above the picker in the same ScrollView. Avoid dragging across the sliders.
    const back = await setting.scroll(node => node.enabled && node.clickable && shows(node, "Back to Joko"),
      "the top of wallpaper settings", "earlier", undefined, false, true).catch(captureFailure);
    await interaction("tap", () => tapNode(back));
    const home = new AndroidScreen();
    await home.wait(node => node.enabled && shows(node, "Open menu"), "Home after leaving wallpaper settings").catch(captureFailure);
    await openFixtureTask(title, false, home);
    const reading = new AndroidScreen();
    await reading.wait(node => shows(node, title), "the original wallpaper reading task after opening the home row");
    const codeSample = (node: AndroidUiNode) => [node.text, node.contentDescription].some(value => /(?:^|\s)CEDAR(?:\s|$)/u.test(value ?? ""));
    let code = await reading.scroll(codeSample, "the original rendered code sample", "earlier", "task.timeline", true, true)
      .catch(captureFailure);
    if (level === 90) {
      // The WebView reports a visible fragment of CEDAR even when the quote above it has been clipped.
      // Place the original code line high in the timeline, leaving room for the quote above and table and formula below.
      const { bounds } = await reading.wait(node => node.enabled && node.scrollable === true && node.resourceId?.endsWith("task.timeline") === true,
        "the original wallpaper task viewport");
      const height = bounds.y2 - bounds.y1;
      const x = Math.round(bounds.x1 + (bounds.x2 - bounds.x1) * 0.028);
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const center = (code.bounds.y1 + code.bounds.y2) / 2;
        const offset = (bounds.y1 + height * 0.29) - center;
        if (Math.abs(offset) < height * 0.06) break;
        const start = Math.round(bounds.y1 + height * (offset > 0 ? 0.3 : 0.7));
        const end = Math.round(start + Math.max(-height * 0.4, Math.min(height * 0.4, offset)));
        await interaction("swipe", () => adb("shell", "input", "swipe", String(x), String(start), String(x), String(end), "450"));
        code = await reading.wait(codeSample, "the original code sample after placing the reading frame");
      }
    }
    expect((reading.current() ?? await nodes()).some(node => node.text === "Showing source. Open again to retry rendering.")).toBe(false);
    const name: WallpaperFrame = `wallpaper-${theme}-${image}`;
    const observation = await waitFor(async () => {
      const frame = await screenshot(name);
      const path = join(dirname(apkPath!), "ui-evidence", frame.file);
      const bytes = await readFile(path);
      const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
      // Sparse OCR sometimes joins a clipped row above the quote to its first
      // glyph. Read both layouts from the same PNG and keep exact words only.
      const transcripts = level === 90 ? [
        await readAndroidScreenshotText(frame.file, true), await readAndroidScreenshotText(frame.file, true, "6")
      ] : [];
      const words = transcripts.flatMap(readAndroidOcrWords).map(({ text, x, y, w, h }) => ({
        text, bounds: [x / width, y / height, w / width, h / height]
      }));
      const detail = level === 90 ? [image === "blurred" ? "blurred" : "sharp"] : [];
      const observed = JSON.parse(await runWallpaperObserver("observe", path, String(level), theme, JSON.stringify(words), ...detail)) as { passed: boolean };
      console.info(JSON.stringify({ phase: name, screenshotSha256: frame.sha256, wordCount: words.length, observed }));
      return observed;
    }, result => result.passed, `rendered wallpaper and reading surfaces at ${theme} ${level}%`, level === 90 ? 45_000 : 14_000);
    expect(observation.passed).toBe(true);
    if (theme === "dark" && image === 90) break;
    await tap("Back to Tasks", true);
    await openSettings();
  }
}

async function inspectAndroidModelFavorites(name: "task-model-favorites" | "new-task-model-favorites"): Promise<AndroidUiNode> {
  const testProvider = (node: AndroidUiNode) => node.enabled && node.clickable
    && /^Show models: .*\btest\b/iu.test(node.contentDescription ?? "");
  const label = "Test provider in the native model source filters";
  const filter = await (name === "new-task-model-favorites" ? scrollToNode(testProvider, label) : waitNode(testProvider, label));
  await interaction("tap", () => tapNode(filter));
  const favorites = new AndroidScreen();
  const saved = (node: AndroidUiNode) => node.enabled && node.clickable && /Test Text.*Saved favorite/u.test(node.contentDescription ?? "");
  const off = (node: AndroidUiNode) => saved(node) && /Effort Off/iu.test(node.contentDescription ?? "");
  const offLabel = "native favorite with reasoning off";
  const mediumFast = (node: AndroidUiNode) => saved(node) && /Effort Medium.*Fast/iu.test(node.contentDescription ?? "");
  const mediumFastLabel = "native favorite with medium effort and fast mode";
  const results = "new-task-model-results";
  const form = "newTask.form";
  const submit = "newTask.submit";
  try {
    await favorites.wait(node => node.contentDescription === filter.contentDescription && node.selected === true, "selected native provider filter");
    if (name === "new-task-model-favorites") {
      // The source filter can be visible with both favorites below the fold.
      // Expose the results from the form gutter before looking for either row.
      await favorites.scroll(node => mediumFast(node) || node.resourceId?.endsWith(submit) === true,
        "the second favorite or the end of the model panel", "later", form, false, true);
      await favorites.scroll(off, offLabel, "earlier", results, true, true);
      await favorites.scroll(mediumFast, mediumFastLabel, "later", results, true, true);
    } else {
      await favorites.wait(off, offLabel);
    }
    const visible = await waitFor(nodes, items => items.some(mediumFast), mediumFastLabel, 15_000);
    expect(visible.some(node => /Test Multimodal/u.test(node.contentDescription ?? ""))).toBe(false);
    await screenshot(name);
    return visible.find(mediumFast)!;
  } catch (error) {
    await screenshot("model-favorites-error").catch(() => undefined);
    const current = await nodes().catch(() => []);
    console.info(JSON.stringify({ phase: name, picker: current.filter(item =>
      [form, results, submit].some(id => item.resourceId?.endsWith(id))
      || item.contentDescription === filter.contentDescription || item.contentDescription?.startsWith("Test Text"))
      .map(({ resourceId, contentDescription, enabled, clickable, selected, scrollable, bounds }) =>
        ({ resourceId, contentDescription, enabled, clickable, selected, scrollable, bounds })) }));
    throw error;
  }
}

async function verifyAndroidToolFocus(): Promise<void> {
  if (!ownedAvd || !adbExecutable || !serial) throw new Error("Android focus verification requires the owned emulator.");
  const runner = new BoundedAndroidCommandRunner();
  const windowQueries = ["window windows", "window displays"];
  const focusQueries = [...windowQueries, "activity activities"];
  const observed: string[] = [];
  let useActivityFallback = false;
  const adapter = new AdbCliAdapter({ executablePath: adbExecutable, runner: {
    async run(request) {
      const args = request.arguments ?? [];
      expect(args.slice(0, 2)).toEqual(["-s", serial]);
      const key = args.slice(2, 4).join(" ") === "shell dumpsys" ? args.slice(4).join(" ") : "";
      if (focusQueries.includes(key)) observed.push(key);
      const result = await runner.run(request);
      return useActivityFallback && windowQueries.includes(key) ? { ...result, stdout: "mCurrentFocus=null" } : result;
    }
  } });
  const signal = AbortSignal.timeout(30_000);
  const focused = await adapter.snapshot(serial, signal);
  const expected = { packageName, activity: expect.stringMatching(/\.MainActivity$/u) };
  expect(focused.currentApp).toMatchObject(expected);
  console.info("Android WindowManager focus", JSON.stringify({ queries: observed, component: focused.currentApp }));
  expect(observed).toEqual(observed.includes("window displays") ? windowQueries : windowQueries.slice(0, 1));
  useActivityFallback = true;
  observed.length = 0;
  const fallback = await adapter.snapshot(serial, signal);
  expect(fallback.currentApp).toMatchObject(expected);
  expect(observed).toEqual(focusQueries);
}

async function tapWorkspaceGuideLink(isAddressField: (node: AndroidUiNode) => boolean,
  expectedAddress = "html-guide/index.html", evidenceName: EvidenceScreenshot = "html-guide-link"): Promise<void> {
  await interaction("tap", async () => {
    const matches = (entry: AndroidUiNode) => entry.text === "Open the guide" || entry.contentDescription === "Open the guide";
    const ready = await waitFor(async () => (await nodes()).find(matches), Boolean, "rendered guide link", 10_000)
      .catch(() => undefined);
    const items = ready ? [ready] : await nodes();
    const link = items.find(matches);
    const frame = await screenshot(evidenceName);
    if (link) {
      if (!link.enabled) throw new Error("The workspace guide link was disabled.");
      await tapNode(link);
      return;
    }

    // UiAutomation may expose just the toolbar. Require the exact visible link
    // below the original address, and use the same physical tap as a node hit.
    const address = items.find(node => isAddressField(node) && node.text === expectedAddress);
    if (!address) throw new Error("The original workspace guide address disappeared before the link tap.");
    const words = readAndroidOcrWords(await readAndroidScreenshotText(frame.file, true));
    const hits = words.filter(word => word.text === "open" && word.y >= address.bounds.y2).flatMap(open => {
      const y = open.y + open.h / 2;
      const [the, guide] = words.filter(word => word.x > open.x && y >= word.y && y <= word.y + word.h)
        .sort((left, right) => left.x - right.x);
      if (the?.text !== "the" || guide?.text !== "guide" || the.x - open.x - open.w > open.h || guide.x - the.x - the.w > the.h) return [];
      return [{ x: Math.round(the.x + the.w / 2), y: Math.round(y) }];
    });
    if (hits.length !== 1) throw new Error("Expected one visible Open the guide link below the original page address.");
    const point = hits[0]!;
    console.log(JSON.stringify({ phase: activeStep?.name, observation: "screenshot-ocr", screenshot: frame.file, sha256: frame.sha256, point }));
    await adb("shell", "input", "tap", String(point.x), String(point.y));
  });
}

async function assertGroupHtmlTitle(title: string, name: EvidenceScreenshot): Promise<void> {
  await assertAndroidWebViewText(title, name);
  await assertReadableWords(title, name);
}

// Accessibility can expose text even when the rendered glyphs blend into the artwork.
async function assertReadableWords(title: string, name: EvidenceScreenshot): Promise<void> {
  await waitFor(async () => {
    const frame = await screenshot(name);
    const path = join(dirname(apkPath!), "ui-evidence", frame.file);
    for (const segmentation of ["11", "6"] as const) {
      const words = readAndroidOcrWords(await readAndroidScreenshotText(frame.file, true, segmentation));
      const result = JSON.parse(await runWallpaperObserver("text-contrast", path, title, JSON.stringify(words))) as { passed: boolean };
      console.info(JSON.stringify({ phase: name, screenshotSha256: frame.sha256, segmentation, result }));
      if (!result.passed) continue;
      if (name === "branch-on-demand" || name === "branch-synced") {
        const bytes = await readFile(path);
        const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
        const bounds = words.map(({ text, x, y, w, h }) => ({ text, bounds: [x / width, y / height, w / width, h / height] }));
        const observed = JSON.parse(await runWallpaperObserver("checkout", path, name, JSON.stringify(bounds))) as { passed: boolean };
        console.info(JSON.stringify({ phase: name, screenshotSha256: frame.sha256, segmentation, observed }));
        if (!observed.passed) continue;
      }
      return true;
    }
    return false;
  }, passed => passed, "legible text " + title, 25_000);
}

async function assertAndroidWebViewText(expectedText: string, name: EvidenceScreenshot, excludedText?: string,
  initial?: readonly AndroidUiNode[]): Promise<void> {
  let visible: { found: boolean; excluded: boolean };
  try {
    const deadline = Date.now() + 10_000;
    visible = await waitFor(async () => {
      const items = initial ?? await nodes(deadline);
      initial = undefined;
      return { found: items.some(node => shows(node, expectedText)),
        excluded: excludedText !== undefined && items.some(node => shows(node, excludedText)) };
    }, item => item.found, "rendered " + expectedText, 10_000);
  } catch (cause) {
    // This WebView can paint its document while UiAutomation only reports the native toolbar.
    const frame = await screenshot(name);
    const rendered = (await readAndroidScreenshotText(frame.file)).toLowerCase().replace(/\s+/gu, " ");
    if (!rendered.includes(expectedText.toLowerCase())) throw cause;
    if (excludedText) expect(rendered).not.toContain(excludedText.toLowerCase());
    console.log(JSON.stringify({ phase: activeStep?.name, observation: "screenshot-ocr", screenshot: frame.file, sha256: frame.sha256 }));
    return;
  }
  await screenshot(name);
  expect(visible.excluded).toBe(false);
}

async function assertRestoredMarkdown(): Promise<void> {
  try {
    await waitNode((node) => node.text?.includes("focus line") === true, "restored canonical file contents");
  } catch (cause) {
    // On this owned AVD the WebView can paint normally while UiAutomation
    // returns only the surrounding native controls after a process restart.
    const frame = activeStep?.screenshots.find((entry) => entry.file === "restored-error.png");
    if (frame === undefined) throw cause;
    const text = await readAndroidScreenshotText(frame.file);
    const rendered = text.toLowerCase().replace(/\s+/gu, " ");
    if (!rendered.includes("readme.md") || !rendered.includes("line 2") || !rendered.includes("first focus line last")) throw cause;
    console.log(JSON.stringify({ phase: "restored-canonical-file", observation: "screenshot-ocr", screenshot: frame.file, sha256: frame.sha256 }));
  }
}

async function readAndroidScreenshotText(file: string, tsv = false, segmentation: "6" | "11" = "11"): Promise<string> {
  const path = join(dirname(apkPath!), "ui-evidence", file);
  return new Promise((resolve) => {
    // The AVD and OCR share the hosted runner. Avoid competing OpenMP pools and distinguish a killed read from a blank page.
    execFile("tesseract", [path, "stdout", "-l", "eng", "--psm", segmentation, ...(tsv ? ["tsv"] : [])],
      { timeout: 12_000, maxBuffer: 64 * 1024, windowsHide: true, env: { ...process.env, OMP_THREAD_LIMIT: "1" } },
      (error, stdout) => {
        if (error) console.warn(JSON.stringify({ phase: "android-ocr", segmentation, code: error.code, signal: error.signal }));
        resolve(error ? "" : stdout);
      });
  });
}

function readAndroidOcrWords(transcript: string): Array<{ text: string; x: number; y: number; w: number; h: number }> {
  return transcript.split(/\r?\n/u).flatMap((line) => {
    const [level, , , , , , left, top, width, height, , text] = line.split("\t");
    const x = Number(left), y = Number(top), w = Number(width), h = Number(height);
    return level === "5" && text && Number.isInteger(x) && x >= 0 && Number.isInteger(y) && y >= 0
      && Number.isInteger(w) && w > 0 && Number.isInteger(h) && h > 0
      ? [{ text: text.trim().toLowerCase(), x, y, w, h }]
      : [];
  });
}

async function waitForStableMessage(body: string): Promise<AndroidUiNode> {
  const isBody = (node: AndroidUiNode) => node.text === body && node.enabled
    && node.bounds.x2 > node.bounds.x1 && node.bounds.y2 > node.bounds.y1;
  await scrollToNode(isBody, "the original message body", "earlier");
  let previousBounds: string | undefined;
  const observed = await waitFor(async () => {
    const items = await nodes();
    const editable = items.some((node) => node.enabled
      && (node.contentDescription === "Paste text" || node.text === "Paste text"));
    const bodies = items.filter(isBody);
    const selectable = bodies.filter((node) => node.longClickable === true);
    // The exported node can cover a selectable paragraph without exposing its long-click flag.
    const unique = bodies.length === 1 ? bodies : selectable;
    const candidate = editable && unique.length === 1 ? unique[0] : undefined;
    const bounds = candidate && JSON.stringify(candidate.bounds);
    const stable = bounds !== undefined && bounds === previousBounds;
    previousBounds = bounds;
    return { source: stable ? candidate : undefined, editable, bodies: bodies.length, selectable: selectable.length };
  }, (state) => state.source !== undefined, "stable native message with an editable composer", 20_000);
  return observed.source!;
}

async function tapSystemMessageQuote(name: "native-user-quote-menu" | "native-assistant-quote-menu"): Promise<void> {
  await interaction("tap", async () => {
    const node = (await nodes()).find((entry) => entry.enabled
      && (entry.text === "Quote selection" || entry.contentDescription === "Quote selection")
      && entry.bounds.x2 > entry.bounds.x1 && entry.bounds.y2 > entry.bounds.y1);
    const frame = await screenshot(name);
    if (node !== undefined) {
      await tapNode(node);
      return;
    }
    // The floating Android selection toolbar can be visible outside the hierarchy dump.
    const words = readAndroidOcrWords(await readAndroidScreenshotText(frame.file, true));
    const actions = words.filter((word) => word.text === "quote").flatMap((quote) => {
      const centerY = quote.y + quote.h / 2;
      const [selection, copy] = words.filter((word) => word.x > quote.x && centerY >= word.y && centerY <= word.y + word.h)
        .sort((left, right) => left.x - right.x);
      if (selection?.text !== "selection" || copy?.text !== "copy" || selection.x - (quote.x + quote.w) > quote.h) return [];
      return [{ x: Math.round((quote.x + selection.x + selection.w) / 2), y: Math.round(centerY) }];
    });
    if (actions.length !== 1) throw new Error("The native selection toolbar did not show a unique Quote selection action next to Copy.");
    const action = actions[0]!;
    console.log(JSON.stringify({ phase: "native-message-quote-menu", observation: "screenshot-ocr",
      screenshot: frame.file, sha256: frame.sha256, point: action }));
    await adb("shell", "input", "tap", String(action.x), String(action.y));
  });
}

async function toggleImageChrome(hidden: EvidenceScreenshot, failed: EvidenceScreenshot): Promise<void> {
  const isCanvas = (node: AndroidUiNode) => node.contentDescription === "Image preview pixel.png";
  const canvas = await waitNode(isCanvas, "the original decoded canvas at 1×");
  const x = String(Math.round((canvas.bounds.x1 + canvas.bounds.x2) / 2));
  const y = String(Math.round((canvas.bounds.y1 + canvas.bounds.y2) / 2));
  // A stationary contact models a short finger tap with distinct native down and up events.
  const tapCanvas = () => interaction("tap", () => adb("shell", "input", "swipe", x, y, x, y, "60"));
  try {
    await tapCanvas();
    await waitFor(nodes, (items) => items.some(isCanvas)
      && !items.some((node) => node.contentDescription === "Copy image" || node.contentDescription === "Close"),
    "the same native image with its controls hidden", 10_000);
    await screenshot(hidden);
    await tapCanvas();
    await waitFor(nodes, (items) => items.some(isCanvas)
      && items.some((node) => node.text?.includes("1.0") === true)
      && items.some((node) => node.contentDescription === "Copy image" && node.enabled),
    "the same native image at 1.0 with its controls restored", 10_000);
  } catch (error) {
    await screenshot(failed).catch(() => undefined);
    throw error;
  }
}

function elapsed(): number { return Math.round(performance.now() - evidenceStarted); }

async function persistEvidence(): Promise<void> {
  if (evidence === undefined) return;
  evidence.elapsedMs = elapsed();
  const directory = join(dirname(apkPath!), "ui-evidence");
  await mkdir(directory, { recursive: true });
  const target = join(directory, "android-operations.json");
  await writeFile(target + ".tmp", JSON.stringify(evidence, null, 2) + "\n");
  await rename(target + ".tmp", target);
}

async function beginStep(name: EvidenceStepName): Promise<void> {
  const definition = evidenceSteps[name];
  activeStep = { name, action: definition.action, startedAfterMs: elapsed(), elapsedMs: 0,
    result: "running", assertions: [], actions: [], screenshots: [] };
  evidence!.steps.push(activeStep);
  await persistEvidence();
}

function failActiveStep(): void {
  if (!activeStep) return;
  activeStep.result = "failed";
  activeStep.elapsedMs = elapsed() - activeStep.startedAfterMs;
  activeStep = undefined;
}

async function completeStep(): Promise<void> {
  activeStep!.result = "passed";
  activeStep!.elapsedMs = elapsed() - activeStep!.startedAfterMs;
  activeStep!.assertions = evidenceSteps[activeStep!.name].assertions.map(name => ({ name, passed: true }));
  await persistEvidence();
  activeStep = undefined;
}

async function interaction<T>(type: EvidenceAction, operation: () => Promise<T>): Promise<T> {
  const action: EvidenceStep["actions"][number] = { type, startedAfterMs: elapsed(), elapsedMs: 0, result: "running" };
  activeStep?.actions.push(action);
  await persistEvidence();
  try {
    const result = await operation();
    action.result = "passed";
    return result;
  } catch (error) {
    action.result = "failed";
    throw error;
  } finally {
    action.elapsedMs = elapsed() - action.startedAfterMs;
    await persistEvidence();
  }
}

async function adb(...args: string[]): Promise<string> {
  return adbUntil(undefined, ...args);
}

async function adbUntil(deadline: number | undefined, ...args: string[]): Promise<string> {
  return (await adbOutput(deadline, args)).toString("utf8");
}

class AndroidFixtureAdbError extends Error {
  constructor(command: string, readonly deviceUnavailable: boolean) {
    super(`The isolated Android fixture command failed (${command}).`);
  }
}

async function adbOutput(deadline: number | undefined, args: readonly string[], maxBuffer = 2 * 1024 * 1024,
  onOutput?: (chunk: Buffer) => void, commandTimeout = 30_000): Promise<Buffer> {
  const timeout = deadline === undefined ? commandTimeout : Math.min(commandTimeout, deadline - Date.now());
  if (timeout <= 0) throw new Error("The isolated Android fixture command deadline elapsed.");
  const started = elapsed();
  return new Promise((accept, reject) => {
    const command = execFile(adbExecutable!, ["-s", serial!, ...args], { encoding: "buffer", timeout, maxBuffer, windowsHide: true },
      (error, stdout, stderr) => {
        // Do not include command arguments or output: pairing input is a transient credential.
        if (error && !(args[0] === "shell" && args[1] === "pidof" && error.code === 1)) {
          const command = args[0] === "exec-out" && args[1] === "uiautomator" ? "ui-hierarchy"
            : args[0] === "exec-out" && args[1] === "screencap" ? "screenshot"
            : args[0] === "shell" && ["am", "dumpsys", "getprop", "input", "pidof", "pm", "sha256sum"].includes(args[1] ?? "")
              ? `shell-${args[1]}` : ["emu", "install", "uninstall", "reverse", "logcat", "wait-for-device"].includes(args[0] ?? "") ? args[0]! : "adb";
          const deviceUnavailable = /device offline|device ['"][^\r\n]*['"] not found|no devices\/emulators found|transport (?:is )?closed|connection reset by peer/iu
            .test(stderr.toString("utf8"));
          if (evidence !== undefined && (evidence.adbFailures?.length ?? 0) < 12) {
            (evidence.adbFailures ??= []).push({
              step: evidence.scenarioResult === "running" ? activeStep?.name ?? "setup" : "cleanup",
              command, afterMs: started, elapsedMs: elapsed() - started,
              ...(typeof error.code === "number" ? { exitCode: error.code } : {}),
              ...(error.signal == null ? {} : { signal: error.signal }),
              deviceUnavailable
            });
          }
          reject(new AndroidFixtureAdbError(command, deviceUnavailable));
        } else accept(stdout);
      });
    if (onOutput) command.stdout?.on("data", onOutput);
  });
}

function assertTaskHeaderBounds(title: AndroidUiNode, controls: readonly AndroidUiNode[], screenWidth: number): void {
  // Android's Text node reports its rendered text bounds, not the flex title
  // slot. Check the real slot between the current leading/trailing controls.
  expect(title.text).toBe(taskName);
  expect(title.bounds.x2).toBeGreaterThan(title.bounds.x1);
  expect(title.bounds.y2).toBeGreaterThan(title.bounds.y1);
  const leading = controls.find((node) => node.contentDescription === "Back to Tasks")!;
  const trailing = controls.filter((node) => node !== leading);
  expect(title.bounds.x1).toBeGreaterThanOrEqual(leading.bounds.x2);
  expect(title.bounds.x2).toBeLessThanOrEqual(Math.min(...trailing.map((node) => node.bounds.x1)));
  expect(title.bounds.y1).toBeGreaterThanOrEqual(Math.min(...controls.map((node) => node.bounds.y1)));
  expect(title.bounds.y2).toBeLessThanOrEqual(Math.max(...controls.map((node) => node.bounds.y2)));
  for (const button of controls) {
    expect(button.bounds.x1).toBeGreaterThanOrEqual(0);
    expect(button.bounds.x2).toBeLessThanOrEqual(screenWidth);
    expect(button.bounds.x2).toBeGreaterThan(button.bounds.x1);
    expect(button.bounds.y2).toBeGreaterThan(button.bounds.y1);
  }
}

async function inspectTaskActions(screenWidth: number): Promise<void> {
  const required = ["Branches", "Controls", "Copy task link", "Files", "Refresh", "Context"];
  const observed = new Set<string>();
  const isMenu = (node: AndroidUiNode) => node.resourceId?.endsWith("task.options.actions") === true
    && node.enabled && node.bounds.x2 > node.bounds.x1 && node.bounds.y2 > node.bounds.y1;
  await waitNode(isMenu, "the native task actions scroll view");
  await screenshot("actions");
  for (let swipes = 0; swipes <= 7; swipes++) {
    const items = await nodes();
    const viewport = items.find(isMenu);
    if (!viewport) throw new Error("The native task actions sheet closed before inspection finished.");
    const visible = items.filter((node) => node.bounds.x2 > node.bounds.x1 && node.bounds.y2 > node.bounds.y1
      && node.bounds.x1 >= viewport.bounds.x1 && node.bounds.x2 <= viewport.bounds.x2
      && node.bounds.y1 >= viewport.bounds.y1 && node.bounds.y2 <= viewport.bounds.y2);
    for (const label of required) {
      const item = visible.find((node) => label === "Context"
        ? node.contentDescription?.startsWith("Context") || node.text?.startsWith("Context")
        : shows(node, label));
      if (!item) continue;
      expect(item.bounds.x1).toBeGreaterThanOrEqual(0);
      expect(item.bounds.x2).toBeLessThanOrEqual(screenWidth);
      observed.add(label);
    }
    if (observed.size === required.length) {
      if (swipes > 0) await screenshot("actions-scrolled");
      return;
    }
    if (swipes === 7 || !viewport.scrollable) break;
    const { x1, x2, y1, y2 } = viewport.bounds;
    const x = Math.round((x1 + x2) / 2), height = y2 - y1;
    // Keep consecutive views overlapping even when the native list adds rows.
    await interaction("swipe", () => adb("shell", "input", "swipe", String(x), String(Math.round(y1 + height * 0.72)),
      String(x), String(Math.round(y1 + height * 0.38)), "500"));
  }
  await screenshot("actions-menu-error").catch(() => undefined);
  throw new Error("The native task action sheet did not expose: " + required.filter(label => !observed.has(label)).join(", "));
}

async function mobileWindow(deadline?: number): Promise<readonly AndroidUiNode[]> {
  if (!ownedAvd || !readerInstalled) throw new Error("An isolated AVD and verified window reader are required.");
  const output = await adbOutput(deadline, ["shell", "am", "instrument", "-w", "-r", readerPackage + "/.MobileWindow"],
    3 * 1024 * 1024);
  return readMobileWindow(output.toString("utf8"));
}

async function nodes(deadline?: number): Promise<readonly AndroidUiNode[]> {
  const observation = evidence?.appWindow;
  if (!observation) return (await nativeHierarchy(deadline)).filter(node => node.packageName === packageName);
  const step = activeStep, started = elapsed();
  const result = await mobileWindow(deadline);
  const duration = elapsed() - started;
  observation.reads++;
  observation.elapsedMs += duration;
  if (step) {
    const timing = step.hierarchy ??= { reads: 0, elapsedMs: 0 };
    timing.reads++;
    timing.elapsedMs += duration;
  }
  return result;
}

async function nativeHierarchy(deadline?: number): Promise<readonly AndroidUiNode[]> {
  const step = activeStep, started = elapsed();
  const output = await adbUntil(deadline, "exec-out", "uiautomator", "dump", "/dev/tty");
  if (step) {
    const timing = step.hierarchy ??= { reads: 0, elapsedMs: 0 };
    timing.reads++;
    timing.elapsedMs += elapsed() - started;
  }
  return parseAndroidHierarchy(output);
}

async function waitForInitialNodeAddress(isPreInput: () => boolean): Promise<void> {
  const deadline = Date.now() + 25_000;
  let retapped = false;
  while (Date.now() < deadline) {
    if (!isPreInput()) throw new Error("The initial connection navigation is no longer before pairing.");
    const items = await nodes(deadline);
    if (!isPreInput()) throw new Error("The initial connection navigation is no longer before pairing.");
    if (Date.now() >= deadline) break;
    const addressLabel = items.some((node) => node.enabled
      && (node.text === "Joko node address" || node.contentDescription === "Joko node address"));
    if (addressLabel && items.some((node) => node.enabled && node.className === "android.widget.EditText"
      && node.bounds.x2 > node.bounds.x1 && node.bounds.y2 > node.bounds.y1)) return;
    const nearby = items.some((node) => node.enabled && (node.text === "Nearby Joko nodes" || node.contentDescription === "Nearby Joko nodes"));
    const targets = items.filter((node) => node.enabled && node.clickable
      && (node.text === "Add Joko node" || node.contentDescription === "Add Joko node")
      && node.bounds.x2 > node.bounds.x1 && node.bounds.y2 > node.bounds.y1);
    if (!retapped && !addressLabel && nearby && targets.length === 1) {
      retapped = true;
      // A repeated tab selection is navigation only. Never apply this recovery
      // to identity checks, pairing, or any action after the first input.
      await interaction("tap", () => {
        if (!isPreInput()) throw new Error("The initial connection navigation is no longer before pairing.");
        return tapNode(targets[0]!, false, deadline);
      });
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, Math.min(10, Math.max(0, deadline - Date.now()))));
  }
  throw new Error("Timed out waiting for empty native node address field.");
}

async function captureInitialConnectionFailure(isPreInput: () => boolean): Promise<void> {
  if (!ownedAvd || activeStep?.name !== "pair-application" || !isPreInput()) return;
  const actualAvd = (await adb("emu", "avd", "name")).split(/\r?\n/u)[0]?.trim();
  if (actualAvd !== avd) throw new Error("The initial connection evidence no longer belongs to the owned AVD.");
  if (!isPreInput()) return;
  try {
    const hierarchy = await nodes();
    if (!isPreInput()) return;
    const directory = join(dirname(apkPath!), "ui-evidence");
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "connection-error-hierarchy.json"), JSON.stringify({
      scope: "pre-input-connection-navigation", target: { serial, avd: actualAvd }, nodes: hierarchy
    }, null, 2) + "\n");
  } finally { if (isPreInput()) await screenshot("connection-error"); }
}

async function captureTransportIdentityFailure(current: OrchestratorE2eFixture, isPrePairing: () => boolean): Promise<void> {
  if (!ownedAvd || activeStep?.name !== 'pair-application' || !isPrePairing()) return;
  const actualAvd = (await adb('emu', 'avd', 'name')).split(/\r?\n/u)[0]?.trim();
  if (actualAvd !== avd || !isPrePairing()) return;
  const deadline = Date.now() + 15_000;
  const [hierarchy, focus, processId] = await Promise.allSettled([
    adbUntil(deadline, 'exec-out', 'uiautomator', 'dump', '/dev/tty'),
    adbUntil(deadline, 'shell', 'dumpsys', 'window', 'windows'),
    adbUntil(deadline, 'shell', 'pidof', packageName)
  ]);
  if (!isPrePairing()) return;
  const parsed = hierarchy.status === 'fulfilled' ? parseAndroidUiNodes(normalizeNativeXmlAttributes(hierarchy.value)) : undefined;
  const responses = current.webRtcResponses.slice(0, 32);
  const directory = join(dirname(apkPath!), 'ui-evidence');
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'connection-identity-error.json'), JSON.stringify({
    scope: 'owned-avd-transport-identity-before-pairing', transport: connectionTransport, target: { serial, avd: actualAvd },
    httpConnectRequests: connectionTransport === 'http-connect' ? current.httpConnectRequests : undefined,
    transportPhase: connectionTransport === 'http-connect' ? (current.httpConnectRequests > (evidence?.httpConnect?.beforePairing ?? 0) ? 'connect-request-observed' : 'no-mobile-connect-request-observed')
      : responses.some(response => response.path.startsWith('/joko.v1.')) ? 'application-response-observed'
      : current.webRtcSignalingRequests > 0 ? 'signaling-request-observed' : 'no-signaling-request-observed',
    signalingRequests: current.webRtcSignalingRequests, responses,
    appProcessId: processId.status === 'fulfilled' && /^[0-9\s]*$/u.test(processId.value) ? processId.value.trim().slice(0, 256) : undefined,
    currentFocus: focus.status === 'fulfilled' ? focus.value.split(/\r?\n/u).filter(line => /mCurrentFocus=|mFocusedApp=|mTopFocusedDisplayId=/u.test(line)).slice(0, 16).map(line => line.slice(0, 512)) : undefined,
    focusedElements: hierarchy.status === 'fulfilled' ? [...hierarchy.value.matchAll(/<node\b[^>]*\bfocused="true"[^>]*>/gu)].slice(0, 16).map(match => match[0].slice(0, 2048)) : undefined,
    hierarchyTruncated: parsed?.truncated === true || (parsed?.nodes.length ?? 0) > 256,
    nodes: parsed?.nodes.slice(0, 256).map(node => ({ packageName: node.packageName, className: node.className,
      text: node.text?.slice(0, 240), label: node.contentDescription?.slice(0, 240), enabled: node.enabled, focusable: node.focusable, bounds: node.bounds }))
  }, null, 2) + '\n');
  // No challenge has been issued and no transient pairing code was entered.
  if (isPrePairing()) await screenshot('connection-identity-error');
}

// Only share one hierarchy within an explicit group of same-screen observations.
// A missing node still gets its own fresh poll and budget. A swipe or other
// recorded input invalidates the entire view, including off-screen coordinates.
class AndroidScreen {
  #items?: readonly AndroidUiNode[];
  #step: EvidenceStep | undefined;
  #actionCount = 0;

  current(): readonly AndroidUiNode[] | undefined {
    return this.#step === activeStep && this.#actionCount === activeStep?.actions.length ? this.#items : undefined;
  }

  async refresh(): Promise<readonly AndroidUiNode[]> {
    this.#step = activeStep;
    this.#actionCount = activeStep?.actions.length ?? 0;
    this.#items = await nodes();
    return this.#items;
  }

  async tap(label: string, scroll = false): Promise<void> {
    const initial = this.current();
    await interaction("tap", () => tapSurface(label, scroll, false, initial));
  }

  async wait(predicate: (node: AndroidUiNode) => boolean, label: string, timeoutMs = 25_000): Promise<AndroidUiNode> {
    const visible = this.current()?.find(predicate);
    if (visible) return visible;
    const found = await waitFor(async () => (await this.refresh()).find(predicate), (node) => node !== undefined, label, timeoutMs).catch(async (error) => {
      if (label === "native gallery decode readiness" || label === "canonical file contents" || label === "canonical file line focus" || label === "native file source copy completion" || label === "restored canonical file contents"
        || label === "restored native task title" || label === "persisted native task input" || label === "restored task Files action"
        || label === "restored canonical file line focus") {
        await screenshot(label === "native gallery decode readiness" ? "gallery-error" : label.startsWith("restored")
          || label === "persisted native task input" ? "restored-error" : "file-error");
        const observed = (await nodes()).map((node) => ({ text: node.text?.slice(0, 240),
          label: node.contentDescription?.slice(0, 240), enabled: node.enabled, bounds: node.bounds })).slice(0, 80);
        throw new Error("Native resource surface unavailable: " + label + ". Fixture resource nodes: " + JSON.stringify(observed));
      }
      throw error;
    });
    if (!found) throw new Error("The expected native Android surface was unavailable: " + label);
    return found;
  }

  async scroll(
    predicate: (node: AndroidUiNode) => boolean,
    label: string,
    direction: "earlier" | "later" = "later",
    scrollContainerId?: string,
    searchBothDirections = false,
    swipeGutter = false,
    swipesPerDirection = 7,
  ): Promise<AndroidUiNode> {
    const hasBounds = ({ bounds }: AndroidUiNode) => bounds.x2 > bounds.x1 && bounds.y2 > bounds.y1;
    const visibleTarget = (node: AndroidUiNode) => hasBounds(node) && predicate(node);
    const scrollViewport = (node: AndroidUiNode) => node.scrollable && node.enabled && hasBounds(node)
      && (scrollContainerId === undefined || node.resourceId?.endsWith(scrollContainerId) === true);
    let items = this.current() ?? await this.refresh();
    if (scrollContainerId !== undefined && !items.some(visibleTarget) && !items.some(scrollViewport)) {
      items = await waitFor(() => this.refresh(), visible => visible.some(visibleTarget) || visible.some(scrollViewport), label, 25_000);
    }
    const directions = searchBothDirections ? [direction, direction === "earlier" ? "later" : "earlier"] : [direction];
    for (const seek of directions) for (let attempt = 0; attempt < swipesPerDirection; attempt += 1) {
      const node = items.find(visibleTarget);
      if (node) return node;
      const viewport = items.filter(scrollViewport)
        .sort((left, right) => (right.bounds.x2 - right.bounds.x1) * (right.bounds.y2 - right.bounds.y1)
          - (left.bounds.x2 - left.bounds.x1) * (left.bounds.y2 - left.bounds.y1))[0];
      if (!viewport) break;
      const width = viewport.bounds.x2 - viewport.bounds.x1;
      const x = Math.round(viewport.bounds.x1 + width * (swipeGutter ? 0.028 : 0.5));
      const inset = Math.max(1, Math.round((viewport.bounds.y2 - viewport.bounds.y1) * (swipeGutter ? 0.27 : 0.15)));
      // Stay inside the observed app viewport: a bottom-edge swipe invokes Home.
      const top = viewport.bounds.y1 + inset;
      const bottom = viewport.bounds.y2 - inset;
      const [start, end] = seek === "earlier" ? [top, bottom] : [bottom, top];
      await interaction("swipe", () => adb("shell", "input", "swipe", String(x), String(start), String(x), String(end), swipeGutter ? "450" : "300"));
      items = await this.refresh();
    }
    const target = items.find(visibleTarget);
    return target ?? this.wait(visibleTarget, label);
  }
}

function waitNode(...args: Parameters<AndroidScreen["wait"]>): Promise<AndroidUiNode> {
  return new AndroidScreen().wait(...args);
}

function scrollToNode(...args: Parameters<AndroidScreen["scroll"]>): Promise<AndroidUiNode> {
  return new AndroidScreen().scroll(...args);
}

async function tap(label: string, scroll = false, leadingText = false): Promise<void> {
  await interaction("tap", () => tapSurface(label, scroll, leadingText));
}

async function openFixtureTask(title = taskName, revealOlder = false, home = new AndroidScreen()): Promise<void> {
  const match = (item: AndroidUiNode) => item.enabled && item.clickable && item.contentDescription === "Open task " + title;
  if (revealOlder) {
    await home.wait(item => item.enabled && item.clickable && shows(item, "Create Partner or group"), "the loaded Partner roster");
    await home.scroll(match, "the older original task after importing two other projects", "later", undefined, true);
  }
  let previousBounds: string | undefined;
  // The preceding Home check may supply the first sample, never the second.
  let initial = home.current();
  const task = await waitFor(async () => {
    const items = initial ?? await nodes();
    initial = undefined;
    const addPartner = items.find((item) => item.enabled && item.clickable && item.contentDescription === "Create Partner or group");
    const matches = items.filter(match);
    const row = matches.length === 1 ? matches[0] : undefined;
    // The roster can move the row on first load, or scroll completely off
    // screen while looking for an older task. Require stable bounds either way.
    if ((!addPartner && !revealOlder) || !row || (addPartner && row.bounds.y1 < addPartner.bounds.y2)
      || row.bounds.x1 >= row.bounds.x2 || row.bounds.y1 >= row.bounds.y2) {
      previousBounds = undefined;
      return undefined;
    }
    const bounds = JSON.stringify(row.bounds);
    const stable = bounds === previousBounds;
    previousBounds = bounds;
    return stable ? row : undefined;
  }, (row) => row !== undefined, "stable Home task row below the Partner roster", 25_000);
  await interaction("tap", () => tapNode(task!));
}

async function tapSurface(label: string, scroll: boolean, leadingText: boolean, initial?: readonly AndroidUiNode[]): Promise<void> {
  const observedResources: string[] = [];
  for (let attempt = 0; attempt < (scroll ? 14 : 1); attempt += 1) {
    const candidates = attempt === 0 && initial ? initial : await nodes();
    if (label === "Workspace image") {
      const resources = candidates.filter((entry) => (entry.text + " " + entry.contentDescription).includes("README.md")
        || (entry.text + " " + entry.contentDescription).includes("Workspace image"));
      if (resources.length > 0) {
        const ready = await waitFor(async () => (await nodes()).find((entry) => entry.contentDescription === label
          || entry.text === label), (entry) => entry !== undefined, "authorized native message image", 15_000).catch(() => undefined);
        if (ready) {
          await adb("shell", "input", "tap", String(Math.round((ready.bounds.x1 + ready.bounds.x2) / 2)),
            String(Math.round((ready.bounds.y1 + ready.bounds.y2) / 2)));
          return;
        }
        await screenshot("resource-candidate");
        observedResources.push(JSON.stringify(resources.map((entry) => ({ text: entry.text,
          label: entry.contentDescription, bounds: entry.bounds, enabled: entry.enabled }))));
      }
    }
    const node = candidates.find((entry) => entry.enabled && entry.contentDescription === label)
      ?? candidates.find((entry) => entry.enabled && entry.text === label);
    if (node) {
      await tapNode(node, leadingText);
      return;
    }
    // Files retains its offset after closing a gallery; search both ways inside its actual viewport.
    if (scroll) {
      const viewport = candidates.filter((entry) => entry.scrollable && entry.enabled
        && entry.bounds.x2 > entry.bounds.x1 && entry.bounds.y2 > entry.bounds.y1)
        .sort((left, right) => (right.bounds.x2 - right.bounds.x1) * (right.bounds.y2 - right.bounds.y1)
          - (left.bounds.x2 - left.bounds.x1) * (left.bounds.y2 - left.bounds.y1))[0];
      if (!viewport) break;
      const x = Math.round((viewport.bounds.x1 + viewport.bounds.x2) / 2);
      const inset = Math.max(1, Math.round((viewport.bounds.y2 - viewport.bounds.y1) * 0.15));
      const top = viewport.bounds.y1 + inset;
      const bottom = viewport.bounds.y2 - inset;
      await interaction("swipe", () => adb("shell", "input", "swipe", String(x), String(attempt < 7 ? bottom : top), String(x),
        String(attempt < 7 ? top : bottom), "300"));
    }
  }
  let node: AndroidUiNode;
  try {
    node = await waitNode((entry) => entry.enabled && (entry.contentDescription === label || entry.text === label), label);
  } catch {
    if (label === "Workspace image") await screenshot("resource-error");
    const labels = (await nodes()).map((entry) => entry.contentDescription).filter((value) => value !== undefined);
    throw new Error("Native surface unavailable: " + label + ". Accessible labels: " + JSON.stringify(labels)
      + (observedResources.length ? ". Resource nodes: " + observedResources.join("; ") : ""));
  }
  await tapNode(node, leadingText);
}

async function tapNode(node: AndroidUiNode, leadingText = false, deadline?: number): Promise<void> {
  // Native selectable text reports paragraph bounds. Touch the LTR fixture's first glyph, not trailing empty space.
  const x = leadingText && !node.contentDescription ? node.bounds.x1 + Math.min(12, (node.bounds.x2 - node.bounds.x1) / 2)
    : (node.bounds.x1 + node.bounds.x2) / 2;
  await adbUntil(deadline, "shell", "input", "tap", String(Math.round(x)),
    String(Math.round((node.bounds.y1 + node.bounds.y2) / 2)));
}

async function fill(label: string, value: string, scroll = false, verifyTrustedIdentity = false): Promise<void> {
  if (verifyTrustedIdentity && label !== 'Trusted node invitation or public key' || value.startsWith('{') && !verifyTrustedIdentity) {
    throw new Error('A native invitation requires its complete trusted input gate.');
  }
  await interaction("text-entry", async () => {
    if (value.length > 32768 || !/^[A-Za-z0-9 .,:/_+\-{}"\[\]]+$/u.test(value)) throw new Error("Native fixture input must be bounded shell-safe ASCII.");
    await tap(label, scroll);
    await adb("shell", "input", "keyevent", "--longpress", "KEYCODE_MOVE_END");
    // The allowlist excludes apostrophes and every shell expansion character;
    // remote single quotes preserve the invitation's literal JSON punctuation.
    if (value.startsWith('{')) {
      // Bound the entire native text operation by its original 30s command
      // budget. Each real prefix receipt lets the controlled WebView settle
      // before more key events; the full-value gate below remains mandatory.
      const deadline = Date.now() + 30_000;
      for (let offset = 0; offset < value.length; offset += 48) {
        const chunk = value.slice(offset, offset + 48), prefix = value.slice(0, offset + chunk.length);
        await adbUntil(deadline, "shell", "input", "text", "'" + chunk.replaceAll(" ", "%s") + "'");
        // The final block uses the original complete-value gate below rather
        // than spending the input budget on the same full hierarchy twice.
        if (offset + chunk.length < value.length) await waitFor(() => nodes(deadline), items => items.some(node => node.enabled
          && node.className === 'android.widget.EditText' && node.text === prefix),
        'complete native invitation input prefix', Math.max(1, deadline - Date.now()));
      }
    } else await adb("shell", "input", "text", "'" + value.replaceAll(" ", "%s") + "'");
    await adb("shell", "input", "keyevent", "KEYCODE_BACK");
  });
  if (verifyTrustedIdentity) await waitNode(node => node.enabled && node.className === 'android.widget.EditText' && node.text === value,
    'native trusted endpoint public key');
}

async function launch(): Promise<void> {
  await interaction("launch", async () => {
    expect(await adb("shell", "am", "start", "-W", "-n", packageName + "/.MainActivity")).toContain("Status: ok");
  });
}

async function digest(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest("hex");
}

async function captureAndroidFrame(): Promise<Buffer> {
  const deadline = Date.now() + 30_000;
  const capture = async (): Promise<Buffer | undefined> => {
    // Read the actual framebuffer in one ADB command. A disconnected stream
    // can end before the final PNG chunk arrives.
    const png = await adbOutput(deadline, ["exec-out", "screencap", "-p"], 8 * 1024 * 1024);
    return png.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))
      && png.subarray(-12).equals(Buffer.from("0000000049454e44ae426082", "hex")) ? png : undefined;
  };
  let png = await capture().catch((error: unknown) => {
    if (!(error instanceof AndroidFixtureAdbError) || !error.deviceUnavailable) throw error;
    return undefined;
  });
  if (png === undefined) {
    // Only repeat the screenshot read after the owned emulator is reachable.
    await adbUntil(deadline, "wait-for-device");
    const actualAvd = (await adbUntil(deadline, "emu", "avd", "name")).split(/\r?\n/u)[0]?.trim();
    if (!ownedAvd || actualAvd !== avd) throw new Error("The owned Android emulator changed during screenshot capture.");
    png = await capture();
  }
  if (png === undefined) throw new Error("The Android screenshot did not contain a complete PNG.");
  return png;
}

async function screenshot(name: EvidenceScreenshot): Promise<EvidenceStep["screenshots"][number]> {
  const png = await captureAndroidFrame();
  const directory = join(dirname(apkPath!), "ui-evidence");
  await mkdir(directory, { recursive: true });
  const file = name + ".png";
  await writeFile(join(directory, file), png);
  const frame = { file, sha256: createHash("sha256").update(png).digest("hex"), capturedAfterMs: elapsed() };
  if (activeStep) {
    const previous = activeStep.screenshots.findIndex(entry => entry.file === file);
    if (previous === -1) activeStep.screenshots.push(frame);
    else activeStep.screenshots[previous] = frame;
  }
  await persistEvidence();
  return frame;
}
