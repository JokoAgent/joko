import { CapabilitySupport, TargetState, capabilityNames } from "@joko/contracts";
import type { MobileAttachmentFiles } from "../mobile-attachment-files";
import { emptyMobileComposerDraft, type MobileComposerDraft } from "../mobile-composer-document";
import type {
  MobileAttachmentPolicy,
  MobileComposerAttachment,
  MobilePickedAttachmentCandidate,
} from "../mobile-attachments";
import type { MobileClient, MobileState } from "../mobile-client";
import { homeSurfaceOwner, readHomeSurfaceUsage, type HomeSurfaceUsageSource } from "../mobile-home-surfaces";
import type {
  ShortcutBackgroundRequest,
  ShortcutDestination,
  ShortcutForegroundAction,
  ShortcutStagedAttachment,
} from "./native";
import { summarizeShortcutTasks } from "./shortcut-catalog";

export interface ShortcutLaunchComposerRequest {
  readonly nonce: string;
  readonly initialText?: string;
  readonly autoStartVoice?: boolean;
}

export interface ShortcutForegroundRuntime {
  snapshot(): MobileState;
  connectProfile(profileId: string): Promise<void>;
  selectSession(sessionId: string): Promise<void>;
  openPage(page: "home" | "new" | "task" | "settings" | "automations" | "partner-directory"): void;
  openRemoteDesktop(targetDeviceId?: string): void;
  openNewTaskWithShortcut(launch: ShortcutLaunchComposerRequest): void;
  openPartnerVoice(partnerId?: string): Promise<void>;
}

export interface ShortcutBackgroundRuntime {
  snapshot(): MobileState;
  isProtectedDataAvailable(): Promise<boolean>;
  connectProfile(profileId: string): Promise<void>;
  createTask(targetId: string, draft: MobileComposerDraft): Promise<{ readonly sessionId?: string; readonly ok: boolean }>;
  stageAttachments?(
    attachments: readonly ShortcutStagedAttachment[],
    targetId?: string,
  ): Promise<readonly MobileComposerAttachment[]>;
  sendPartnerMessage?(partnerId: string | undefined, message: string, attachments: readonly ShortcutStagedAttachment[]): Promise<{
    readonly ok: boolean;
    readonly sessionId?: string;
    readonly partnerName?: string;
    readonly errorCode?: string;
    readonly errorMessage?: string;
  }>;
  readQuotaSource?(): HomeSurfaceUsageSource | undefined;
  cleanupAttachments(requestId: string): void;
  locale(): string;
}

export type ShortcutBackgroundResult = Record<string, unknown> & { readonly ok: boolean };

function resolveDefaultTargetId(state: MobileState): string | undefined {
  const owner = state.owner;
  if (!owner) return undefined;
  const textBackends = new Set(
    owner.backends
      .filter(backend => backend.capabilities?.capabilities.some(
        cap => cap.name === capabilityNames.inputText && cap.support === CapabilitySupport.SUPPORTED,
      ))
      .map(backend => backend.backendId),
  );
  const candidates = owner.targets.filter(
    target => target.state === TargetState.ACTIVE && textBackends.has(target.backendId),
  );
  return candidates[0]?.targetId;
}

async function ensureConnectedProfile(
  snapshot: () => MobileState,
  connectProfile: (profileId: string) => Promise<void>,
  requestedProfileId?: string,
): Promise<{ readonly ok: true; readonly profileId: string; readonly nodeName: string } | {
  readonly ok: false;
  readonly errorCode: "not_connected" | "node_offline" | "no_online_node";
  readonly nodeName?: string;
}> {
  const state = snapshot();
  const targetId = requestedProfileId ?? state.activeProfileId ?? state.automaticProfileId ?? state.saved[0]?.profileId;
  if (!targetId) return { ok: false, errorCode: "not_connected" };
  const profile = state.saved.find(item => item.profileId === targetId);
  if (!profile) return { ok: false, errorCode: "no_online_node" };
  if (state.activeProfileId !== targetId || state.status !== "connected") {
    try {
      await connectProfile(targetId);
    } catch {
      return { ok: false, errorCode: "node_offline", nodeName: profile.displayName || profile.profileId };
    }
  }
  const after = snapshot();
  if (after.status !== "connected" || after.activeProfileId !== targetId) {
    return { ok: false, errorCode: "node_offline", nodeName: profile.displayName || profile.profileId };
  }
  return { ok: true, profileId: targetId, nodeName: profile.displayName || profile.profileId };
}

export async function executeShortcutForegroundAction(
  action: ShortcutForegroundAction,
  runtime: ShortcutForegroundRuntime,
): Promise<boolean> {
  if (action.profileId) {
    const state = runtime.snapshot();
    const saved = state.saved.find(item => item.profileId === action.profileId);
    if (saved && (state.activeProfileId !== saved.profileId || state.status !== "connected")) {
      try { await runtime.connectProfile(saved.profileId); }
      catch { /* Keep best-effort navigation into the app so user can inspect status. */ }
    }
  } else if (action.kind === "voice_call" || action.kind === "open_session"
    || (action.kind === "open_destination" && action.destination === "pending-tasks")) {
    const state = runtime.snapshot();
    if (state.status !== "connected") {
      const targetId = state.activeProfileId ?? state.automaticProfileId ?? state.saved[0]?.profileId;
      if (targetId) {
        try { await runtime.connectProfile(targetId); }
        catch { /* Keep best-effort navigation into the app so user can inspect status. */ }
      }
    }
  }

  switch (action.kind) {
    case "voice_new_task":
      runtime.openNewTaskWithShortcut({
        nonce: action.id,
        ...(action.initialText ? { initialText: action.initialText } : {}),
        autoStartVoice: true,
      });
      return true;
    case "new_task":
      runtime.openNewTaskWithShortcut({
        nonce: action.id,
        ...(action.initialText ? { initialText: action.initialText } : {}),
        autoStartVoice: false,
      });
      return true;
    case "voice_call":
      await runtime.openPartnerVoice(action.partnerId);
      return true;
    case "open_session":
      if (action.sessionId) {
        try {
          await runtime.selectSession(action.sessionId);
          runtime.openPage("task");
          return true;
        } catch {
          runtime.openPage("home");
          return false;
        }
      }
      runtime.openPage("home");
      return true;
    case "open_destination":
      return openShortcutDestination(action.destination ?? "pending-tasks", runtime);
  }
}

async function openShortcutDestination(
  destination: ShortcutDestination,
  runtime: ShortcutForegroundRuntime,
): Promise<boolean> {
  switch (destination) {
    case "new-task":
      runtime.openPage("new");
      return true;
    case "remote-desktop":
      runtime.openRemoteDesktop();
      return true;
    case "usage":
      runtime.openPage("settings");
      return true;
    case "automations":
      runtime.openPage("automations");
      return true;
    case "home":
      runtime.openPage("home");
      return true;
    case "pending-tasks": {
      const summary = summarizeShortcutTasks(runtime.snapshot());
      if (summary.topSession) {
        try {
          await runtime.selectSession(summary.topSession.sessionId);
          runtime.openPage("task");
          return true;
        } catch {
          runtime.openPage("home");
          return true;
        }
      }
      runtime.openPage("home");
      return true;
    }
  }
}

function formatCompactTokens(total: number): string {
  if (!Number.isFinite(total) || total <= 0) return "0";
  if (total >= 1_000_000_000) return `${(total / 1_000_000_000).toFixed(1)}B`;
  if (total >= 1_000_000) return `${(total / 1_000_000).toFixed(1)}M`;
  if (total >= 1_000) return `${(total / 1_000).toFixed(1)}K`;
  return String(Math.round(total));
}

export async function stageShortcutAttachments(input: {
  readonly profileId?: string;
  readonly policy?: MobileAttachmentPolicy;
  readonly attachmentFiles?: Pick<MobileAttachmentFiles, "stageCandidates">;
  readonly newId: () => string;
  readonly attachments: readonly ShortcutStagedAttachment[];
}): Promise<readonly MobileComposerAttachment[]> {
  if (input.attachments.length === 0) return [];
  if (!input.profileId || !input.policy || !input.attachmentFiles) {
    throw new Error("Attachments cannot be staged for this shortcut destination.");
  }
  const candidates: readonly MobilePickedAttachmentCandidate[] = input.attachments.map(item => ({
    uri: item.uri,
    fileName: item.name,
    mediaType: item.mimeType || (item.kind === "image" ? "image/jpeg" : "application/octet-stream"),
    byteSize: item.size,
  }));
  return input.attachmentFiles.stageCandidates(
    input.profileId,
    [],
    input.policy,
    candidates,
    input.newId,
  );
}

export async function sendShortcutPartnerMessage(input: {
  readonly client: Pick<MobileClient, "state" | "select" | "send">
    & Partial<Pick<MobileClient, "partnerDirectoryTransport" | "partnerVoiceTransport" | "taskAttachmentControls">>;
  readonly attachmentFiles?: Pick<MobileAttachmentFiles, "stageCandidates">;
  readonly newId: () => string;
  readonly partnerId?: string;
  readonly message: string;
  readonly attachments: readonly ShortcutStagedAttachment[];
  readonly signal?: AbortSignal;
}): Promise<{
  readonly ok: boolean;
  readonly sessionId?: string;
  readonly partnerName?: string;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}> {
  if (input.signal?.aborted) {
    return { ok: false, errorCode: "cancelled" };
  }
  const signal = input.signal
    ? AbortSignal.any([input.signal, AbortSignal.timeout(8_000)])
    : AbortSignal.timeout(8_000);
  const directory = input.client.partnerDirectoryTransport?.();
  let chosen: { readonly partnerId: string; readonly displayName: string; readonly sessionId: string } | undefined;
  if (directory) {
    try {
      const catalog = await directory.list(signal);
      const ready = catalog.partners.filter(
        partner => partner.lifecycle === "active"
          && partner.initializationState === "ready"
          && Boolean(partner.canonicalSessionId)
          && !partner.pauseCleanupPending,
      );
      const match = input.partnerId
        ? ready.find(partner => partner.partnerId === input.partnerId)
        : ready[0];
      if (match?.canonicalSessionId) {
        chosen = { partnerId: match.partnerId, displayName: match.displayName, sessionId: match.canonicalSessionId };
      }
    } catch {
      return { ok: false, errorCode: "partner_unavailable" };
    }
  } else {
    const voiceTransport = input.client.partnerVoiceTransport?.(() => false);
    if (voiceTransport) {
      try {
        const rows = await voiceTransport.list(signal);
        const match = input.partnerId
          ? rows.find(row => row.id === input.partnerId) ?? rows[0]
          : rows[0];
        if (match) {
          chosen = { partnerId: match.id, displayName: match.name, sessionId: match.sessionId };
        }
      } catch {
        return { ok: false, errorCode: "partner_unavailable" };
      }
    }
  }

  if (!chosen) {
    return { ok: false, errorCode: "partner_unavailable" };
  }
  const ownerSession = input.client.state.owner?.sessions.find(
    session => session.sessionId === chosen.sessionId && !session.archived,
  );
  if (!ownerSession) {
    return { ok: false, errorCode: "partner_unavailable" };
  }
  if (input.signal?.aborted) {
    return { ok: false, errorCode: "cancelled" };
  }
  await input.client.select(chosen.sessionId);
  if (input.signal?.aborted) {
    return { ok: false, errorCode: "cancelled" };
  }
  const loadedSession = input.client.state.detail?.sessions.find(session => session.sessionId === chosen.sessionId);
  if (input.client.state.selectedId !== chosen.sessionId || !loadedSession) {
    return { ok: false, errorCode: "partner_unavailable", errorMessage: "Partner task could not be opened." };
  }

  const staged = await stageShortcutAttachments({
    profileId: input.client.state.activeProfileId,
    policy: input.client.taskAttachmentControls?.()?.policy,
    attachmentFiles: input.attachmentFiles,
    newId: input.newId,
    attachments: input.attachments,
  });
  if (input.signal?.aborted) {
    return { ok: false, errorCode: "cancelled" };
  }
  const base = emptyMobileComposerDraft();
  const draft: MobileComposerDraft = {
    ...base,
    text: input.message,
    attachments: staged,
  };
  const ok = await input.client.send(draft, staged.length === 0 ? { keepComposerDraft: true } : {});
  if (!ok) {
    return { ok: false, errorCode: "failed", errorMessage: "Could not send message to Partner." };
  }
  return {
    ok: true,
    sessionId: chosen.sessionId,
    partnerName: chosen.displayName,
  };
}

export interface ShortcutBackgroundExecutionOptions {
  readonly signal?: AbortSignal;
  readonly isRequestPending?: () => boolean;
}

class ShortcutRequestCancelledError extends Error {
  constructor() {
    super("Shortcut request was cancelled.");
  }
}

export async function executeShortcutBackgroundRequest(
  request: ShortcutBackgroundRequest,
  runtime: ShortcutBackgroundRuntime,
  options?: ShortcutBackgroundExecutionOptions,
): Promise<ShortcutBackgroundResult> {
  const assertActive = () => {
    if (options?.signal?.aborted || (options?.isRequestPending && !options.isRequestPending())) {
      throw new ShortcutRequestCancelledError();
    }
  };
  try {
    assertActive();
    const unlocked = await runtime.isProtectedDataAvailable();
    assertActive();
    if (!unlocked) {
      return { ok: false, errorCode: "device_locked" };
    }

    const initialState = runtime.snapshot();
    const hasRequestedSavedNode = typeof request.profileId === "string"
      && initialState.saved.some(
        item => item.profileId === request.profileId
          && !["missing", "unreadable", "identity-conflict"].includes(item.credentialState),
      );
    if (!homeSurfaceOwner(initialState) && !hasRequestedSavedNode) {
      return { ok: false, errorCode: "not_connected" };
    }

    switch (request.kind) {
      case "send_task": {
        const prompt = (request.prompt ?? "").trim();
        const attachments = request.attachments ?? [];
        if (!prompt && attachments.length === 0) {
          return { ok: false, errorCode: "empty_input" };
        }
        const connected = await ensureConnectedProfile(runtime.snapshot, runtime.connectProfile, request.profileId);
        assertActive();
        if (!connected.ok) {
          return {
            ok: false,
            errorCode: connected.errorCode,
            ...(connected.nodeName ? { nodeName: connected.nodeName } : {}),
          };
        }
        const state = runtime.snapshot();
        const targetId = resolveDefaultTargetId(state);
        if (!targetId) {
          return { ok: false, errorCode: "node_offline", nodeName: connected.nodeName };
        }
        const base = emptyMobileComposerDraft();
        const stagedAttachments = attachments.length > 0 && runtime.stageAttachments
          ? await runtime.stageAttachments(attachments, targetId)
          : [];
        assertActive();
        const draft: MobileComposerDraft = {
          ...base,
          text: prompt,
          attachments: stagedAttachments,
        };
        const created = await runtime.createTask(targetId, draft);
        if (!created.ok || !created.sessionId) {
          return { ok: false, errorCode: "failed", errorMessage: "Could not send task." };
        }
        const profile = state.saved.find(item => item.profileId === connected.profileId);
        const deepLink = profile
          ? `joko://task/${encodeURIComponent(created.sessionId)}?${new URLSearchParams({ profile: profile.profileId, server: profile.serverId })}`
          : "";
        return {
          ok: true,
          sessionId: created.sessionId,
          profileId: connected.profileId,
          nodeName: connected.nodeName,
          deepLink,
        };
      }

      case "message_partner": {
        const message = (request.message ?? "").trim();
        const attachments = request.attachments ?? [];
        if (!message && attachments.length === 0) {
          return { ok: false, errorCode: "empty_input" };
        }
        if (!runtime.sendPartnerMessage) {
          return { ok: false, errorCode: "partner_unavailable" };
        }
        const connected = await ensureConnectedProfile(runtime.snapshot, runtime.connectProfile, request.profileId);
        assertActive();
        if (!connected.ok) {
          return {
            ok: false,
            errorCode: connected.errorCode,
            ...(connected.nodeName ? { nodeName: connected.nodeName } : {}),
          };
        }
        const sent = await runtime.sendPartnerMessage(request.partnerId, message, attachments);
        if (!sent.ok) {
          return {
            ok: false,
            errorCode: sent.errorCode ?? "partner_unavailable",
            ...(sent.errorMessage ? { errorMessage: sent.errorMessage } : {}),
          };
        }
        const state = runtime.snapshot();
        const profile = state.saved.find(item => item.profileId === connected.profileId);
        const deepLink = sent.sessionId && profile
          ? `joko://task/${encodeURIComponent(sent.sessionId)}?${new URLSearchParams({ profile: profile.profileId, server: profile.serverId })}`
          : "";
        return {
          ok: true,
          sessionId: sent.sessionId ?? "",
          profileId: connected.profileId,
          nodeName: connected.nodeName,
          partnerName: sent.partnerName ?? "Partner",
          deepLink,
        };
      }

      case "get_task_status": {
        assertActive();
        const state = runtime.snapshot();
        const summary = summarizeShortcutTasks(state);
        const activeNode = state.saved.find(item => item.profileId === state.activeProfileId);
        return {
          ok: true,
          waitingCount: summary.waitingCount,
          unreadCount: summary.unreadCount,
          runningCount: summary.runningCount,
          ...(summary.topSession ? { topTaskTitle: summary.topSession.displayName } : {}),
          ...(activeNode ? { topTaskNodeName: activeNode.displayName || activeNode.profileId } : {}),
          ...(summary.topTaskLink ? { topTaskLink: summary.topTaskLink } : {}),
        };
      }

      case "get_quota_summary": {
        const connected = await ensureConnectedProfile(runtime.snapshot, runtime.connectProfile, request.profileId);
        assertActive();
        if (!connected.ok) {
          return {
            ok: false,
            errorCode: connected.errorCode,
            ...(connected.nodeName ? { nodeName: connected.nodeName } : {}),
          };
        }
        const source = runtime.readQuotaSource?.();
        const state = runtime.snapshot();
        const owner = homeSurfaceOwner(state);
        if (!source || !owner) {
          return { ok: false, errorCode: "node_offline", nodeName: connected.nodeName };
        }
        const locale = runtime.locale() === "zh-CN" ? "zh-CN" : "en";
        const signal = options?.signal
          ? AbortSignal.any([options.signal, AbortSignal.timeout(10_000)])
          : AbortSignal.timeout(10_000);
        const projection = await readHomeSurfaceUsage(source, owner, locale, signal);
        assertActive();
        const activeNode = state.saved.find(item => item.profileId === connected.profileId);
        const nodeName = activeNode?.displayName || connected.nodeName || "Joko";
        const parts = projection.quotas.slice(0, 4).map(row => `${row.title} ${row.remaining}%`);
        const totalTokens = projection.usage ? Number(projection.usage.totalTokens) : undefined;
        const todayTokens = totalTokens !== undefined && Number.isFinite(totalTokens)
          ? formatCompactTokens(totalTokens) : undefined;
        const lowestRemainingPercent = projection.quotas.length > 0
          ? Math.min(...projection.quotas.map(row => row.remaining)) : undefined;
        const summaryParts: string[] = [];
        if (parts.length > 0) summaryParts.push(`${nodeName}: ${parts.join(", ")}`);
        if (todayTokens) {
          summaryParts.push(locale === "zh-CN" ? `今日用量：${todayTokens} tokens` : `Today: ${todayTokens} tokens`);
        }
        const summary = summaryParts.length > 0
          ? summaryParts.join(". ")
          : (locale === "zh-CN" ? "暂无额度数据。" : "No quota data available yet.");
        return {
          ok: true,
          profileId: connected.profileId,
          nodeName,
          summary,
          ...(lowestRemainingPercent !== undefined ? { lowestRemainingPercent } : {}),
          ...(todayTokens !== undefined ? { todayTokens } : {}),
        };
      }
      default:
        return { ok: false, errorCode: "failed", errorMessage: "Unsupported shortcut request." };
    }
  } catch (error) {
    if (error instanceof ShortcutRequestCancelledError || options?.signal?.aborted) {
      return { ok: false, errorCode: "cancelled" };
    }
    return {
      ok: false,
      errorCode: "failed",
      errorMessage: error instanceof Error ? error.message : "Could not complete shortcut request.",
    };
  } finally {
    if (request.attachments && request.attachments.length > 0) {
      runtime.cleanupAttachments(request.id);
    }
  }
}
