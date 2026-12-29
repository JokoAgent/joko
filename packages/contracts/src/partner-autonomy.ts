import { create, equals } from "@bufbuild/protobuf";
import { PartnerChannelSelectionSchema, type GetPartnerGlanceResponse, type PartnerChannelSelection, type PartnerGlanceRow,
  type ReadPartnerChannelResponse, type SetPartnerChannelPinnedResponse } from "./gen/joko/v1/partner_autonomy_pb.js";
import type { ListPartnerTaskOutputsResponse, PartnerTaskGroup, PartnerTaskOutput } from "./gen/joko/v1/partner_pb.js";
import type { PartnerNightlyLearningApi } from "./partner-nightly-learning.js";
import type { PartnerRoutineApi } from "./partner-routines.js";

export const PARTNER_TODO_CHECK_CREATION_REQUEST_ID = "builtin-todo-check-v1";
export interface PartnerAutonomyApi {
  readonly ownerKey: string;
  readChannel(selection: PartnerChannelSelection, signal: AbortSignal, beforeCursor?: bigint): Promise<ReadPartnerChannelResponse>;
  pinChannel(selection: PartnerChannelSelection, sessionRevision: bigint, pinned: boolean, signal: AbortSignal): Promise<void>;
  glance(partnerId: string, signal: AbortSignal, page?: { readonly token: string; readonly offset: number }, includeWorkspace?: boolean,
    assistantGroup?: PartnerTaskGroup): Promise<GetPartnerGlanceResponse>;
  outputs(partnerId: string, signal: AbortSignal): Promise<readonly PartnerTaskOutput[]>;
  nightlyLearning?(partnerId: string): PartnerNightlyLearningApi;
  routines?(partnerId: string): Pick<PartnerRoutineApi, "ownerKey" | "list" | "save">;
}
interface AutonomyRpc {
  readPartnerChannel(request: { selection: PartnerChannelSelection; beforeCursor?: bigint }, options: { signal: AbortSignal }): Promise<ReadPartnerChannelResponse>;
  setPartnerChannelPinned(request: { selection: PartnerChannelSelection; operationId: string; expectedSessionRevision: { value: bigint }; pinned: boolean },
    options: { signal: AbortSignal }): Promise<SetPartnerChannelPinnedResponse>;
  getPartnerGlance(request: { partnerId: string; snapshotToken: string; offset: number; includeWorkspace: boolean; assistantGroup?: PartnerTaskGroup }, options: { signal: AbortSignal }): Promise<GetPartnerGlanceResponse>;
  listPartnerTaskOutputs(request: { partnerId: string; forGlance: boolean }, options: { signal: AbortSignal }): Promise<ListPartnerTaskOutputsResponse>;
}
export function validPartnerChannel(row: PartnerGlanceRow, partnerId: string) {
  const channel = row.channel;
  return !!partnerId && row.creatorPartnerId === partnerId && !!row.sessionId && !!row.targetId && row.generation > 0n && row.readOnly
    && !row.group && !row.interactionId && !row.question && !!channel?.bindingKey && !!channel.connectionKey && !!channel.displayName.trim()
    && !!channel.activityAt && !!channel.sessionRevision?.value;
}

export function partnerChannelSelection(partnerId: string, revision: bigint, row: PartnerGlanceRow) {
  if (!row.online || !revision || !validPartnerChannel(row, partnerId)) throw new Error("The original channel changed.");
  return create(PartnerChannelSelectionSchema, { partnerId, partnerRevision: { value: revision }, sessionId: row.sessionId,
    targetId: row.targetId, generation: row.generation, bindingKey: row.channel!.bindingKey });
}
/** Web and Mobile share generated payloads and the same connection retirement fence. */
export function createPartnerAutonomyApi(input: { readonly rpc: AutonomyRpc; readonly ownerKey: string;
  readonly newOperationId: () => string;
  readonly assertCurrent: (signal: AbortSignal) => void;
  readonly nightlyLearning?: PartnerAutonomyApi["nightlyLearning"];
  readonly routines?: PartnerAutonomyApi["routines"] }): PartnerAutonomyApi {
  const check = (signal: AbortSignal) => { signal.throwIfAborted(); input.assertCurrent(signal); };
  const invoke = async <T>(signal: AbortSignal, action: () => Promise<T>): Promise<T> => { check(signal); const value = await action(); check(signal); return value; };
  return { ownerKey: input.ownerKey,
    ...(input.nightlyLearning === undefined ? {} : { nightlyLearning: input.nightlyLearning }),
    ...(input.routines === undefined ? {} : { routines: input.routines }),
    glance: (partnerId, signal, page, includeWorkspace = false, assistantGroup) => invoke(signal, async () => {
      const value = await input.rpc.getPartnerGlance({ partnerId, snapshotToken: page?.token ?? "", offset: page?.offset ?? 0,
        includeWorkspace: !page && includeWorkspace, ...(assistantGroup ? { assistantGroup } : {}) }, { signal });
      if (value.partnerId !== partnerId || (assistantGroup ? !value.assistantGroup || value.partnerRevision : !value.partnerRevision || value.assistantGroup)
        || !value.snapshotToken || value.rows.length > 50
        || page && value.snapshotToken !== page.token || value.nextOffset !== undefined && value.nextOffset !== (page?.offset ?? 0) + 50
        || new Set(value.rows.map(row => row.sessionId)).size !== value.rows.length
        || value.rows.some(row => !row.sessionId || !row.targetId || row.generation < 1n || !row.phaseSince
          || row.channel && !validPartnerChannel(row, partnerId))) {
        throw new Error("The task observation page is invalid.");
      }
      return value;
    }),
    readChannel: (selection, signal, beforeCursor) => invoke(signal, async () => {
      const page = await input.rpc.readPartnerChannel({ selection, beforeCursor }, { signal });
      if (!page.selection || !equals(PartnerChannelSelectionSchema, page.selection, selection) || page.messages.length > 50
        || page.messages.some((item, index) => !item.sentAt || !item.text || item.text.length > 4096 || item.cursor < 1n
          || beforeCursor !== undefined && item.cursor >= beforeCursor || index > 0 && item.cursor <= page.messages[index - 1]!.cursor)
        || page.nextBeforeCursor !== undefined && (page.nextBeforeCursor < 1n
          || beforeCursor !== undefined && page.nextBeforeCursor >= beforeCursor
          || page.messages.some(item => item.cursor < page.nextBeforeCursor!))) throw new Error("Invalid channel history.");
      return page;
    }),
    pinChannel: (selection, sessionRevision, pinned, signal) => invoke(signal, async () => {
      const result = await input.rpc.setPartnerChannelPinned({ selection, operationId: input.newOperationId(),
        expectedSessionRevision: { value: sessionRevision }, pinned }, { signal });
      if (!result.selection || !equals(PartnerChannelSelectionSchema, result.selection, selection)) throw new Error("The original channel changed.");
    }),
    outputs: (partnerId, signal) => invoke(signal, async () => {
      const value = await input.rpc.listPartnerTaskOutputs({ partnerId, forGlance: true }, { signal });
      if (value.partnerId !== partnerId || value.outputs.some(item => !item.sessionId || !item.sourceId || !item.sourceRevision)) throw new Error("The output owner is invalid.");
      return value.outputs;
    }) };
}

const english = {
  channels: "Channel tasks", pinChannel: "Pin to inbox", unpinChannel: "Unpin", pinned: "Pinned", previous: "Earlier messages",
  channelEmpty: "No text messages on this page.", channelFailed: "This channel could not refresh. Reopen it from recent activity.",
  sender: "Sender", assistant: "Partner", allChannels: "All channel tasks", backToTasks: "Back to tasks",
  projects: "Linked projects", automations: "Routines and schedules", running: "Running", queued: "Queued", disabled: "Disabled",
  enabled: "Enabled", workspaceFailed: "The workspace could not refresh.", openWorkspace: "Open workbench",
  glance: "At a glance", close: "Close", refresh: "Refresh", failed: "Recent activity could not refresh.", loading: "Loading…",
  silent: "Silent tasks", recent: "Recent tasks", more: "Show more", less: "Show less", unread: "Unread", requests: "Pull requests", openFailed: "The pull request could not be opened.",
  routineUpdateFailed: "The routine could not be updated. Check its current status before trying again.",
  computers: "Computer", outputs: "Outputs", here: "Home computer", online: "Online", offline: "Offline", offlineCount: "{count} offline computers", computersFailed: "Computers could not refresh. Retry."
};
const chinese: typeof english = {
  channels: "渠道任务", pinChannel: "置顶到收件箱", unpinChannel: "取消置顶", pinned: "已置顶", previous: "更早的消息",
  channelEmpty: "本页没有文字消息。", channelFailed: "渠道刷新失败，请从近况重新打开。", sender: "发送者", assistant: "伙伴",
  allChannels: "全部渠道任务", backToTasks: "返回任务列表",
  projects: "绑定项目", automations: "例行与定时任务", running: "进行中", queued: "排队中", disabled: "已停用",
  enabled: "已启用", workspaceFailed: "工作台刷新失败。", openWorkspace: "打开工作台",
  glance: "近况", close: "关闭", refresh: "刷新", failed: "近期活动刷新失败。", loading: "加载中…",
  silent: "静默任务", recent: "近期任务", more: "查看更多", less: "收起", unread: "未读", requests: "合并请求", openFailed: "无法打开合并请求。",
  routineUpdateFailed: "例行任务更新失败。请在重试前查看当前状态。",
  computers: "电脑", outputs: "输出内容", here: "主力电脑", online: "在线", offline: "离线", offlineCount: "{count} 台电脑离线", computersFailed: "无法读取电脑，请重试。"
};
export function partnerAutonomyMessages(locale?: string): typeof english { return locale === "zh-CN" ? chinese : english; }
/** RPC rejections that precede a transactional Partner mutation. */
export function partnerMutationWasRejected(error: unknown): boolean {
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  return typeof code === "number" && [3, 5, 6, 7, 9, 10, 11, 16].includes(code);
}
