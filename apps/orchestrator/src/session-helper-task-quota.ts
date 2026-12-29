import type { ProviderAccountUsageSnapshot, ProviderAccountUsageWindow, SessionDescriptor } from "@joko/core";
import { ACP_ENGINE_KIND } from "./extension-acp-adapter.js";
import type { ProviderGroupRuntime } from "./provider-group-runtime.js";
import type { ProviderSharingHome, ProviderSharingHomeAuthority } from "./provider-sharing-home.js";
import { PROVIDER_GROUP_QUOTA_MAX_AGE_MS, selectedModelBucket } from "./provider-group-quota.js";
import { fromProtoTimestamp } from "./proto-mapper.js";

const unavailable = { status: "unavailable" } as const;
function creditBalance(value: string | undefined) {
  if (!value || !/^\d+(?:\.\d+)?$/u.test(value) || !Number.isFinite(Number(value))) return null;
  return { remaining: Number(value), total: null, unit: "credits", resetsAt: null };
}
function known(at: number, now: number) {
  return Number.isSafeInteger(at) && at > 0 && at <= now && now - at < PROVIDER_GROUP_QUOTA_MAX_AGE_MS;
}

function accountQuota(snapshot: ProviderAccountUsageSnapshot, modelId: string, remote: boolean) {
  const now = Date.now(), bucket = selectedModelBucket(snapshot.buckets, modelId, now);
  if (snapshot.buckets?.length && !bucket) return unavailable;
  const account = bucket ?? snapshot;
  const windows: { kind: string; usedPercent: number; windowMinutes?: number; resetsAt?: number }[] = [];
  let stale = !known(snapshot.observedAt, now);
  const append = (kind: string, window?: ProviderAccountUsageWindow) => {
    if (!window || !Number.isFinite(window.usedPercent) || window.usedPercent < 0) return;
    if (window.resetAt !== undefined && window.resetAt <= now) stale = true;
    windows.push({ kind, usedPercent: window.usedPercent, windowMinutes: window.windowMinutes, resetsAt: window.resetAt });
  };
  append("primary", account.primaryWindow);
  append("secondary", account.secondaryWindow);
  append("scoped", snapshot.modelWindows?.find(row => row.modelId === modelId)?.window);
  const balance = creditBalance((account.credits ?? snapshot.credits)?.balance);
  if (!windows.length && !balance) return unavailable;
  return { status: stale || !windows.length ? "stale" : "available", source: remote ? "device" : "local",
    updatedAt: snapshot.observedAt, windows, balance };
}

/** Re-resolve the original task after every remote observation. No route,
 * model, device, member or other account identifier leaves the owner. */
export async function readHelperTaskQuota(
  load: () => SessionDescriptor | undefined,
  groups: Pick<ProviderGroupRuntime, "taskMember" | "sources" | "ownerTaskQuota">,
  home: Pick<ProviderSharingHome, "insights">,
  authority: ProviderSharingHomeAuthority
) {
  const current = () => {
    authority.signal.throwIfAborted(); authority.assertCurrent();
    const task = load();
    if (!task || task.remoteWorkspace || task.hidden || task.deletedAt !== undefined) return;
    const member = groups.taskMember(task.id);
    const { backendId, providerId, modelId } = member ?? task;
    if (!providerId || !modelId) return;
    const source = groups.sources().find(row => row.backendId === backendId && row.providerId === providerId &&
      (!member || row.key === member.memberKey && row.nodeId === member.nodeId));
    if (!source?.available || source.agentKind === ACP_ENGINE_KIND || source.kind === "share" && source.remoteGroup ||
      source.kind === "device" && (!source.remotelyEnabled || !task.binding.nativeSessionId ||
      source.controllerDeviceId !== authority.deviceId)) return;
    source.assertCurrent();
    const key = JSON.stringify([task.id, task.createdAt, task.targetId, task.backendId, task.providerId, task.modelId, task.binding,
      member, source.key, source.nodeId, source.nativeBackendInstanceGeneration, source.subscriptionSourceKey, source.received,
      source.kind, source.accessKind, source.controllerDeviceId, source.remoteGroup]);
    return { source, key, backendId, providerId, modelId };
  };
  try {
    const route = current();
    if (!route) return unavailable;
    const { source, backendId, providerId, modelId } = route;
    if (source.kind === "share") {
      if (!source.received) return unavailable;
      const details = await home.insights(source.received.joinId, false, authority, { singleAccountOnly: true });
      source.assertCurrent();
      if (current()?.key !== route.key || !details.visibility?.quota || details.quotaStatus !== "ready" ||
        details.quotaPartial || details.accounts.length !== 1) return unavailable;
      const account = details.accounts[0]!;
      if (account.state === "unlimited") return { status: "unlimited", source: "shared" };
      const usage = account.usage, updatedAt = fromProtoTimestamp(usage?.observedAt);
      if (account.state !== "ready" || !usage || updatedAt === undefined || usage.primaryWindow || usage.secondaryWindow ||
        usage.modelWindows.length || usage.buckets.length) return unavailable;
      const balance = creditBalance(usage.credits?.balance);
      return balance ? { source: "shared", status: known(updatedAt, Date.now()) ? "available" : "stale", updatedAt, windows: [], balance } : unavailable;
    }
    if (source.accessKind !== "subscription") return unavailable;
    const snapshot = await groups.ownerTaskQuota(backendId, providerId, authority.signal);
    source.assertCurrent();
    if (current()?.key !== route.key || snapshot?.providerId !== providerId) return unavailable;
    return accountQuota(snapshot, modelId, source.kind === "device");
  } catch {
    authority.signal.throwIfAborted(); authority.assertCurrent();
    return unavailable;
  }
}
