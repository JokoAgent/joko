import { ErrorSeverity, RecoveryActionKind } from "./gen/joko/v1/common_pb.js";
import { QueueInputDispatchOutcome, QueueItemState, type QueueItem } from "./gen/joko/v1/runtime_pb.js";

/** Standard capability identifiers shared by public contracts and capability-driven clients. */
export const capabilityNames = {
  sessionDiscovery: "session.discovery",
  sessionCatalog: "session.catalog",
  sessionAutoTitle: "session.auto_title",
  sessionAiRename: "session.ai_rename",
  sessionSummary: "session.summary",
  sessionResume: "session.resume",
  sessionDetach: "session.detach",
  sessionFork: "session.fork",
  sessionSideChat: "session.side_chat",
  sessionPrewarm: "session.prewarm",
  sessionClone: "session.clone",
  sessionRewind: "session.rewind",
  sessionTree: "session.tree",
  sessionMessageDelete: "session.message_delete",
  sessionReset: "session.reset",
  reviewIsolated: "review.isolated",
  turnStream: "turn.stream",
  turnAbort: "turn.abort",
  turnGracefulStop: "turn.graceful_stop",
  turnSteer: "turn.steer",
  turnFollowUp: "turn.follow_up",
  queueCancel: "queue.cancel",
  queueEdit: "queue.edit",
  queueReorder: "queue.reorder",
  queuePause: "queue.pause",
  inputText: "input.text",
  inputImage: "input.image",
  /** ImageRef is accepted, but only the attachment name and type reach the engine. */
  inputImageMetadata: "input.image_metadata",
  inputFile: "input.file",
  inputMention: "input.mention",
  voiceInput: "input.voice",
  remoteHostCatalog: "remote_host.catalog",
  remoteHostManagement: "remote_host.management",
  remoteHostConnectionControl: "remote_host.connection_control",
  remoteHostConnectionTest: "remote_host.connection_test",
  remoteHostTrustReset: "remote_host.trust_reset",
  remoteHostCommandExecution: "remote_host.command_execution",
  remoteHostProcessStreaming: "remote_host.process_streaming",
  remoteHostFileTransfer: "remote_host.file_transfer",
  remoteHostTcpForwarding: "remote_host.tcp_forwarding",
  remoteHostBackendRuntimeSetup: "remote_host.backend_runtime_setup",
  modelList: "model.list",
  modelSwitch: "model.switch",
  modelEffort: "model.effort",
  modelFastMode: "model.fast_mode",
  modelWorkingContext: "model.working_context",
  modelPricing: "model.pricing",
  providerManagedCatalog: "provider.managed_catalog",
  providerAccountUsage: "provider.account_usage",
  providerAccountResets: "provider.account_resets",
  providerEngineAccounts: "provider.engine_accounts",
  providerEngineAccountUsage: "provider.engine_account_usage",
  permissionModes: "permission.modes",
  permissionChange: "permission.change",
  planMode: "plan_mode",
  contextUsage: "context.usage",
  contextCompact: "context.compact",
  sessionExport: "session.export",
  sessionPortableTransfer: "session.portable_transfer",
  workspaceFiles: "workspace.files",
  workspaceFilesWatch: "workspace.files.watch",
  workspaceFilesWrite: "workspace.files.write",
  workspaceDiff: "workspace.diff",
  workspaceGeneratedFiles: "workspace.generated_files",
  workspaceDiffSources: "workspace.diff.sources",
  workspaceDiffImagePreview: "workspace.diff.image_preview",
  workspaceDiffStage: "workspace.diff.stage",
  workspaceDiffUnstage: "workspace.diff.unstage",
  workspaceDiffRevert: "workspace.diff.revert",
  workspaceDiffCommit: "workspace.diff.commit",
  workspaceDiffPush: "workspace.diff.push",
  workspaceDiffLocalMerge: "workspace.diff.local_merge",
  workspaceRewind: "workspace.rewind",
  workspaceExtraDirs: "workspace.extra_dirs",
  interactionPermission: "interaction.permission",
  interactionQuestion: "interaction.question",
  interactionPlanReview: "interaction.plan_review",
  backgroundTasks: "background.tasks",
  backgroundTasksCancel: "background.tasks.cancel",
  subagentsList: "subagents.list",
  subagentsDetail: "subagents.detail",
  subagentsTranscript: "subagents.transcript",
  subagentsStop: "subagents.stop",
  subagentsSteer: "subagents.steer",
  subagentsFollowUp: "subagents.follow_up",
  subagentsResume: "subagents.resume",
  runtimeCommands: "runtime.commands",
  runtimeTools: "runtime.tools",
  runtimeResources: "runtime.resources",
  runtimeProcessUsage: "runtime.process_usage",
  runtimeProcessTerminate: "runtime.process_terminate",
  runtimeUserShell: "runtime.user_shell",
  toolMcp: "tool.mcp",
  toolBrowser: "tool.browser",
  toolComputer: "tool.computer",
  toolAndroid: "tool.android",
} as const;

export type StandardCapabilityName = (typeof capabilityNames)[keyof typeof capabilityNames];

/** Resolve the native history format of a Backend that supports portable transfer. */
export function portableSessionNativeFormat(backendId: string): string {
  if (backendId === "codex") return "codex-native-portable-session-v1";
  if (backendId === "claude-code") return "claude-native-portable-session-v1";
  return "native-portable-session-v1";
}

/** Pause reason for pending input held by the Owner's Stop action. */
export const queuePauseForStopReason = "Paused while stopping the current run.";

/** Explicit expected-revision fence for creating a path that must not exist. */
export const workspaceEntryAbsentRevision = "workspace-entry:absent:v1";

/** Raster formats rendered side by side in Git Review. SVG stays text-only until sanitized. */
export const reviewImageRasterMimeByExtension: ReadonlyMap<string, string> = new Map([
  [".png", "image/png"],
  [".apng", "image/apng"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".jfif", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".avif", "image/avif"],
  [".bmp", "image/bmp"],
  [".ico", "image/x-icon"]
]);

export function reviewImageMimeType(path: string): string | undefined {
  const normalized = path.replace(/\\/gu, "/");
  const name = normalized.slice(normalized.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot < 0 ? undefined : reviewImageRasterMimeByExtension.get(name.slice(dot).toLowerCase());
}

/** These failures require an explicit text-only continuation on the original task. */
export function isAcpMediaFailure(code: string | undefined): code is "ACP_INLINE_MEDIA_LIMIT" | "ACP_UNREADABLE_MEDIA" {
  return code === "ACP_INLINE_MEDIA_LIMIT" || code === "ACP_UNREADABLE_MEDIA";
}

/** Only the host's current, undispatched input can be resumed after restoring its working directory. */
export function queueWorkdirMissing(item: QueueItem): boolean {
  return item.state === QueueItemState.FAILED && item.retryBeforeDispatch && item.runId !== ""
    && item.dispatchOutcome === QueueInputDispatchOutcome.NOT_DISPATCHED && item.error?.code === "WORKDIR_MISSING";
}

/** Queue wait durations are measured from the version timestamp of the same item. */
export function queueQuotaRetryAt(item: QueueItem): number | undefined {
  const stamp = item.version?.updatedAt;
  if (item.state !== QueueItemState.ACCEPTED || item.error?.severity !== ErrorSeverity.WAITING || stamp === undefined) return undefined;
  const delay = item.error.recoveryActions.find(action => action.kind === RecoveryActionKind.WAIT)?.retryAfter;
  if (delay === undefined || delay.seconds < 0n || delay.nanos < 0 || delay.nanos >= 1_000_000_000) return undefined;
  const at = Number(stamp.seconds + delay.seconds) * 1_000 + (stamp.nanos + delay.nanos) / 1_000_000;
  return Number.isSafeInteger(at) && at > 0 && at <= 8_640_000_000_000_000 ? at : undefined;
}
