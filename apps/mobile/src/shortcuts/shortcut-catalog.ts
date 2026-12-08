import { SessionAttentionKind, SessionState, type Session } from "@joko/contracts";
import type { MobileState } from "../mobile-client";
import { homeSurfaceOwner } from "../mobile-home-surfaces";
import { mobileSessionAttention } from "../mobile-session-attention";
import { mobileUsageTimestamp } from "../mobile-account-usage";
import type {
  ShortcutCatalogNode,
  ShortcutCatalogPartner,
  ShortcutCatalogPayload,
  ShortcutCatalogTaskStatus,
} from "./native";

export interface ShortcutPartnerCatalogEntry {
  readonly id: string;
  readonly partnerId: string;
  readonly name: string;
  readonly profileId?: string;
  readonly hostName?: string;
  readonly hostOnline?: boolean;
  readonly isDefault?: boolean;
}

export interface ShortcutPendingTaskSummary {
  readonly waitingCount: number;
  readonly unreadCount: number;
  readonly runningCount: number;
  readonly topSession?: Session;
  readonly topKind?: "waiting" | "unread" | "running";
  readonly topTaskLink?: string;
}

function cleanLabel(value: string | undefined, maxLength = 120): string {
  const cleaned = (value ?? "").replace(/[\u0000-\u001f\u007f]+/gu, " ").replace(/\s+/gu, " ").trim();
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength - 1)}…` : cleaned;
}

export function summarizeShortcutTasks(state: MobileState): ShortcutPendingTaskSummary {
  const sessions = state.owner?.sessions ?? [];
  const activeProfile = state.saved.find(item => item.profileId === state.activeProfileId);
  const candidates: Array<{ readonly session: Session; readonly kind: "waiting" | "unread" | "running"; readonly at: number }> = [];
  let waitingCount = 0;
  let unreadCount = 0;
  let runningCount = 0;

  for (const session of sessions) {
    if (session.archived || session.hidden || session.provisionalDraftId || session.derivationOrigin?.sideChat) {
      continue;
    }
    const at = mobileUsageTimestamp(session.lastActivityAt) ?? 0;
    if (session.state === SessionState.WAITING && session.nativeBinding?.runtimeAttached === true) {
      waitingCount += 1;
      candidates.push({ session, kind: "waiting", at });
      continue;
    }
    if (session.state === SessionState.RUNNING && session.nativeBinding?.runtimeAttached === true) {
      runningCount += 1;
      candidates.push({ session, kind: "running", at });
      continue;
    }
    const attention = mobileSessionAttention(state.owner, session);
    if (attention?.kind === SessionAttentionKind.DONE || attention?.kind === SessionAttentionKind.ERROR) {
      unreadCount += 1;
      candidates.push({ session, kind: "unread", at });
    }
  }

  const rank = { waiting: 3, unread: 2, running: 1 };
  candidates.sort((left, right) =>
    rank[right.kind] - rank[left.kind]
    || right.at - left.at
    || left.session.sessionId.localeCompare(right.session.sessionId)
  );
  const top = candidates[0];
  let topTaskLink: string | undefined;
  if (top && activeProfile) {
    const query = new URLSearchParams({ profile: activeProfile.profileId, server: activeProfile.serverId });
    topTaskLink = `joko://task/${encodeURIComponent(top.session.sessionId)}?${query}`;
  }
  return Object.freeze({
    waitingCount,
    unreadCount,
    runningCount,
    ...(top ? { topSession: top.session, topKind: top.kind } : {}),
    ...(topTaskLink ? { topTaskLink } : {}),
  });
}

export function buildShortcutCatalog(
  state: MobileState,
  partners: readonly ShortcutPartnerCatalogEntry[],
  now = Date.now(),
): ShortcutCatalogPayload | null {
  const ownerKey = homeSurfaceOwner(state);
  if (!ownerKey) return null;

  const nodes: ShortcutCatalogNode[] = state.saved
    .filter(profile => !["missing", "unreadable", "identity-conflict"].includes(profile.credentialState))
    .slice(0, 32)
    .map(profile => ({
      id: profile.profileId,
      name: cleanLabel(profile.displayName || profile.profileId, 100) || profile.profileId,
      online: profile.profileId === state.activeProfileId && state.status === "connected",
    }));

  const normalizedPartners: ShortcutCatalogPartner[] = partners.slice(0, 32).map((partner, index) => ({
    id: partner.id,
    partnerId: partner.partnerId,
    name: cleanLabel(partner.name || partner.partnerId, 100) || partner.partnerId,
    ...(partner.profileId ? { profileId: partner.profileId } : {}),
    ...(partner.hostName ? { hostName: cleanLabel(partner.hostName, 100) } : {}),
    ...(partner.hostOnline !== undefined ? { hostOnline: partner.hostOnline } : {}),
    isDefault: partner.isDefault ?? index === 0,
  }));

  const activeNode = nodes.find(node => node.id === state.activeProfileId);
  const summary = summarizeShortcutTasks(state);
  const taskStatus: ShortcutCatalogTaskStatus = {
    waitingCount: summary.waitingCount,
    unreadCount: summary.unreadCount,
    runningCount: summary.runningCount,
    updatedAtMs: now,
    ...(summary.topSession ? { topTaskTitle: cleanLabel(summary.topSession.displayName, 120) || "Task" } : {}),
    ...(activeNode ? { topTaskNodeName: activeNode.name } : {}),
    ...(summary.topTaskLink ? { topTaskLink: summary.topTaskLink } : {}),
    ...(summary.topKind ? { topTaskKind: summary.topKind } : {}),
  };

  return Object.freeze({
    version: 1,
    ownerKey,
    updatedAtMs: now,
    defaultProfileId: state.activeProfileId ?? state.automaticProfileId ?? nodes[0]?.id ?? null,
    nodes,
    partners: normalizedPartners,
    taskStatus,
  });
}

export function stableShortcutCatalogFingerprint(payload: ShortcutCatalogPayload | null): string {
  if (!payload) return "";
  return JSON.stringify({
    ownerKey: payload.ownerKey,
    defaultProfileId: payload.defaultProfileId,
    nodes: payload.nodes,
    partners: payload.partners,
    taskStatus: payload.taskStatus ? {
      waitingCount: payload.taskStatus.waitingCount,
      unreadCount: payload.taskStatus.unreadCount,
      runningCount: payload.taskStatus.runningCount,
      topTaskTitle: payload.taskStatus.topTaskTitle,
      topTaskNodeName: payload.taskStatus.topTaskNodeName,
      topTaskLink: payload.taskStatus.topTaskLink,
      topTaskKind: payload.taskStatus.topTaskKind,
    } : null,
  });
}
