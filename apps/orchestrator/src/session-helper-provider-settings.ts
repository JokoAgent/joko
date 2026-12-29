import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { create } from "@bufbuild/protobuf";
import * as contract from "@joko/contracts";
import { z } from "zod";
import type { BridgeToolCallContext } from "./mcp-router.js";
import { fromGroupStrategy } from "./provider-group-wire.js";
import { isLocalScriptDevice, safeUsageId, type ProviderReadContext } from "./schedule-script-usage.js";
import { SessionHelperError } from "./session-helper-error.js";
import type { ProviderToolOwner, ProviderToolServices } from "./session-helper-provider-access.js";

export const providerQuery = z.strictObject({
  device: z.string().regex(/^[A-Za-z0-9._:-]{1,256}$/u).optional(),
  providerId: z.string().min(1).max(256).refine(safeUsageId)
});
const key = z.string().regex(/^[a-zA-Z0-9._:-]{1,300}$/u);
const keys = z.array(key).min(1).max(512).refine(items => new Set(items).size === items.length);
const memberUpdate = z.strictObject({
  key, paused: z.boolean().optional(), limit: z.int().min(1).max(16).nullable().optional().describe("null removes this group's concurrency limit."),
  weight: z.int().min(1).max(100).optional().describe("Only for an existing weighted group.")
}).refine(row => row.paused !== undefined || row.limit !== undefined || row.weight !== undefined);
const get = z.strictObject({ action: z.literal("get") });
const groupChange = z.strictObject({
  action: z.literal("save"),
  strategy: z.enum(["order", "expiring"]).optional().describe("Use a fixed order or prefer quota that expires sooner."),
  autoSwitch: z.boolean().optional(), allowFast: z.boolean().optional(),
  add: keys.optional().describe("Unblocked candidate keys. A new group includes its local account."),
  remove: keys.optional().describe("Local members cannot be removed individually."),
  order: keys.optional().describe("All final keys, keeping the local computer in its position."),
  update: z.array(memberUpdate).min(1).max(512).refine(rows => new Set(rows.map(row => row.key)).size === rows.length).optional()
}).refine(row => Object.values(row).filter(value => value !== undefined).length > 1);
export const configureGroup = providerQuery.extend({ change: z.discriminatedUnion("action", [
  get, z.strictObject({ action: z.literal("candidates") }), z.strictObject({ action: z.literal("delete") }), groupChange
]) });
export const configurePolicy = providerQuery.extend({ change: z.union([
  get, z.strictObject({ action: z.literal("set"), setting: z.literal("allowFast"), value: z.boolean() }),
  z.strictObject({ action: z.literal("set"), setting: z.literal("shareVisibility"),
    value: z.strictObject({ quota: z.boolean().optional(), usage: z.boolean().optional() })
      .refine(row => row.quota !== undefined || row.usage !== undefined) })
]) });
type Input = z.infer<typeof configureGroup> | z.infer<typeof configurePolicy>;
type Action = contract.ProviderSettingsRequest["action"];
type Response = contract.ProviderSettingsResponse;

export function isProviderSettingsRead(name: string, args: unknown) {
  const change = (name === "configure_provider_group" ? configureGroup : name === "configure_provider_policy" ? configurePolicy : undefined)
    ?.safeParse(args).data?.change;
  return change?.action === "get" || change?.action === "candidates";
}

function command(group: boolean, change: Input["change"]): Action {
  switch (change.action) {
    case "get": return group ? { case: "getGroup", value: true } : { case: "getPolicy", value: true };
    case "candidates": return { case: "candidates", value: true };
    case "delete": return { case: "deleteGroup", value: true };
    case "set": return change.setting === "allowFast" ? { case: "allowFast", value: change.value }
      : { case: "visibility", value: create(contract.ProviderVisibilityChangeSchema, change.value) };
    case "save": return { case: "saveGroup", value: create(contract.ProviderGroupChangeSchema, {
      strategy: change.strategy === undefined ? undefined : change.strategy === "order"
        ? contract.ProviderGroupStrategy.ORDERED : contract.ProviderGroupStrategy.LEAST_BUSY,
      autoSwitch: change.autoSwitch, allowFast: change.allowFast, add: change.add, remove: change.remove, order: change.order,
      update: change.update?.map(({ limit, ...row }) => create(contract.ProviderGroupMemberChangeSchema, {
        ...row, capacity: limit === undefined ? undefined : limit === null ? { case: "unlimited", value: true } : { case: "limit", value: limit }
      }))
    }) };
  }
}

function invalid(): never { throw new SessionHelperError("PROVIDER_UNAVAILABLE", "Check the original Provider settings on that computer."); }
function memberView(member?: contract.ProviderGroupMember) {
  if (!member || !key.safeParse(member.key).success || !safeUsageId(member.nodeId) || !safeUsageId(member.providerId)
    || member.capacity !== undefined && (!Number.isInteger(member.capacity) || member.capacity < 1 || member.capacity > 16)
    || !Number.isInteger(member.weight) || member.weight < 1 || member.weight > 100) invalid();
  const kind = member.kind === contract.ProviderGroupMemberKind.LOCAL ? "local"
    : member.kind === contract.ProviderGroupMemberKind.DEVICE ? "device" : member.kind === contract.ProviderGroupMemberKind.SHARE ? "share" : invalid();
  return { key: member.key, kind, deviceId: member.nodeId, providerId: member.providerId,
    limit: member.capacity ?? null, weight: member.weight, paused: member.paused };
}
function strategyName(value: contract.ProviderGroupStrategy) {
  const pick = fromGroupStrategy(value);
  return pick === "least_busy" ? "expiring" : pick === "ordered" ? "order" : pick;
}

// Project only the requested settings. Account labels, share identities, other
// policies and the review token stay outside both the model and its receipt.
function project(response: Response, change: Input["change"], group: boolean) {
  const { view } = response;
  if (change.action === "candidates") {
    if (view.case !== "candidates") invalid();
    return { candidates: view.value.candidates.map(row => {
      const member = memberView(row.member);
      return { ...member, blocked: !row.available || member.kind !== "local" && !row.remotelyEnabled };
    }) };
  }
  if (group) {
    if (view.case !== "group" || view.value.key?.backendId !== response.backendId || view.value.key.providerId !== response.providerId) invalid();
    const { config, revision, fastPolicySupported } = view.value;
    if (change.action === "save" && !config || change.action === "delete" && config) invalid();
    const members = config?.members.map(memberView) ?? [];
    if (config && (!members.length || new Set(members.map(row => row.key)).size !== members.length)) invalid();
    return { ...(change.action === "save" && { saved: true }), ...(change.action === "delete" && { deleted: true }),
      group: { revision: revision.toString(), fastPolicySupported, config: config ? {
        strategy: strategyName(config.strategy), autoSwitch: config.autoSwitch,
        ...(fastPolicySupported && { allowFast: config.allowFast ?? true }), members
      } : null } };
  }
  if (view.case !== "policy") invalid();
  const { visibility, allowFast, fastUnavailable, visibilityUnavailable } = view.value;
  const speed = fastUnavailable ? { error: "UNAVAILABLE" } : allowFast === undefined ? { supported: false } : { supported: true, allowFast };
  const share = visibilityUnavailable ? { error: "UNAVAILABLE" } : !visibility ? { error: "NOT_FOUND" }
    : visibility.quota === undefined || visibility.usage === undefined ? invalid() : { quota: visibility.quota, usage: visibility.usage };
  if (change.action === "set") {
    if (change.setting === "allowFast") {
      if (fastUnavailable || change.value !== allowFast) invalid();
      return { setting: change.setting, allowFast: speed };
    }
    if (visibilityUnavailable || !visibility || change.value.quota !== undefined && change.value.quota !== visibility.quota
      || change.value.usage !== undefined && change.value.usage !== visibility.usage) invalid();
    return { setting: change.setting, shareVisibility: share };
  }
  return { allowFast: speed, shareVisibility: share };
}

function deny(): never { throw new SessionHelperError("PERMISSION_DENIED", "The original owner input and approval are required."); }
function uncertain(): never {
  throw new SessionHelperError("DELIVERY_UNKNOWN", "The change may have applied. Check the original Provider on that computer. Do not retry automatically.");
}

function approvalText(zh: boolean, change: Input["change"]) {
  switch (change.action) {
    case "delete": return zh ? "删除整个供应组并解除任务绑定" : "Delete the entire group and release its task bindings";
    case "save": return zh ? "修改供应组。成员和顺序将影响任务使用的账号与电脑" : "Change the group. Members and order affect which accounts and computers run tasks.";
    case "set": return change.setting === "allowFast"
      ? zh ? "修改此供应商的全局 Fast 开关，可能影响用量" : "Change Fast for this Provider. This can affect usage."
      : zh ? "修改此供应商的共享成员能看到的额度与用量" : "Change the quota and usage visible to this Provider’s share members.";
    default: return deny();
  }
}

export async function configureProvider(services: ProviderToolServices, name: string, input: Input,
  context: BridgeToolCallContext, owner: ProviderToolOwner, read: ProviderReadContext) {
  const { groups, store } = services;
  const { connection, backendId, assertCurrent, signal } = owner;
  const { device, providerId, change } = input;
  const check = () => { signal.throwIfAborted(); assertCurrent(); };
  const group = name === "configure_provider_group";
  const local = isLocalScriptDevice(device, groups.scriptUsage.nodeId);
  const scope = { scope: local ? "local" : "remote", deviceId: local ? "local" : device!, providerId };
  const action = command(group, change);
  const endpoint = local ? groups.providerSettings.capture(backendId, providerId, signal, check)
    : groups.scriptDevices.captureSettings(device!, providerId, read);
  const result = (response: Response) => {
    check();
    if (response.providerId !== providerId || response.instanceGeneration < 1n) invalid();
    return { ...scope, ...project(response, change, group) };
  };
  if (change.action === "get" || change.action === "candidates") return result(await endpoint(action, ""));

  const { requestIdentity, effectIdentity, inputQueueItem: queue } = context;
  if (!queue || !requestIdentity || !effectIdentity || !/^[a-f0-9]{64}$/u.test(requestIdentity) || !/^[a-f0-9]{64}$/u.test(effectIdentity)) deny();
  const operationId = "helper-settings-" + requestIdentity;
  const operation = { id: "helper-provider-" + requestIdentity, kind: name,
    body: { effectIdentity, inputId: queue.id, runId: queue.runId, attemptId: queue.attemptId, sessionId: context.sessionId,
      generation: context.generation, backendId, ...scope, change } };
  const claim = () => store.claimAuthorizedDeferredEffectOperation<object>(connection.id, connection.authKeyDigest, operation);
  const receipt = (response: Response) => ({ nodeId: response.nodeId, backendId: response.backendId,
    generation: response.instanceGeneration.toString(), result: result(response) });
  if (store.findOperation(operation.id)) {
    try {
      const previous = claim();
      if (previous.claimed) uncertain();
      const live = receipt(await endpoint(command(group, { action: "get" }), ""));
      if (!isDeepStrictEqual(previous.value, live)) uncertain();
      return live.result;
    } catch { uncertain(); }
  }

  const preview = await endpoint(action, operationId);
  const expected = receipt(preview);
  if ("group" in expected.result && expected.result.group) {
    // The preview carries the revision being approved. A successful group
    // mutation advances exactly once, including removal of the final group.
    expected.result.group.revision = (BigInt(expected.result.group.revision) + 1n).toString();
  }
  if (!/^[a-f0-9]{64}$/u.test(preview.reviewId) || preview.operationId !== operationId) invalid();
  const zh = services.locale === "zh-CN";
  const approved = await services.approve({
    id: "helper-provider-approval-" + randomUUID(), queueId: queue.id, connectionId: connection.id, generation: context.generation,
    tool: name, risk: "high", assertCurrent: check, title: zh ? "修改供应商设置？" : "Change Provider settings?",
    summary: [scope.deviceId, providerId, approvalText(zh, change), JSON.stringify(change)].join("\n")
  }, signal);
  check();
  if (!approved) deny();
  const claimed = claim();
  if (!claimed.claimed) uncertain();
  const { bodyHash } = claimed.operation;
  try {
    const applied = await endpoint(action, operationId, preview.reviewId);
    if (applied.reviewId !== preview.reviewId || applied.operationId !== operationId) uncertain();
    const actual = receipt(applied);
    if (!isDeepStrictEqual(actual, expected)) uncertain();
    return store.completeAuthorizedDeferredEffectOperation(connection.id, connection.authKeyDigest, operation.id, bodyHash, () => actual).value.result;
  } catch {
    store.failEffectOperation(operation.id, bodyHash, new Error("Unconfirmed Provider settings change."));
    uncertain();
  }
}
