import type { GetPartnerGlanceResponse } from "./gen/joko/v1/partner_autonomy_pb.js";
import type { ListPartnerTaskOutputsResponse, PartnerTaskGroup, PartnerTaskOutput } from "./gen/joko/v1/partner_pb.js";
import type { PartnerNightlyLearningApi } from "./partner-nightly-learning.js";
import type { PartnerRoutineApi } from "./partner-routines.js";

export const PARTNER_TODO_CHECK_CREATION_REQUEST_ID = "builtin-todo-check-v1";
export interface PartnerAutonomyApi {
  readonly ownerKey: string;
  glance(partnerId: string, signal: AbortSignal, page?: { readonly token: string; readonly offset: number }, includeWorkspace?: boolean,
    assistantGroup?: PartnerTaskGroup): Promise<GetPartnerGlanceResponse>;
  outputs(partnerId: string, signal: AbortSignal): Promise<readonly PartnerTaskOutput[]>;
  nightlyLearning?(partnerId: string): PartnerNightlyLearningApi;
  routines?(partnerId: string): Pick<PartnerRoutineApi, "ownerKey" | "list" | "save">;
}
interface AutonomyRpc {
  getPartnerGlance(request: { partnerId: string; snapshotToken: string; offset: number; includeWorkspace: boolean; assistantGroup?: PartnerTaskGroup }, options: { signal: AbortSignal }): Promise<GetPartnerGlanceResponse>;
  listPartnerTaskOutputs(request: { partnerId: string; forGlance: boolean }, options: { signal: AbortSignal }): Promise<ListPartnerTaskOutputsResponse>;
}
/** Web and Mobile share generated payloads and the same connection retirement fence. */
export function createPartnerAutonomyApi(input: { readonly rpc: AutonomyRpc; readonly ownerKey: string;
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
        || value.rows.some(row => !row.sessionId || !row.targetId || row.generation < 1n || !row.phaseSince)) {
        throw new Error("The task observation page is invalid.");
      }
      return value;
    }),
    outputs: (partnerId, signal) => invoke(signal, async () => {
      const value = await input.rpc.listPartnerTaskOutputs({ partnerId, forGlance: true }, { signal });
      if (value.partnerId !== partnerId || value.outputs.some(item => !item.sessionId || !item.sourceId || !item.sourceRevision)) throw new Error("The output owner is invalid.");
      return value.outputs;
    }) };
}

const english = {
  projects: "Linked projects", automations: "Routines and schedules", running: "Running", queued: "Queued", disabled: "Disabled",
  enabled: "Enabled", workspaceFailed: "The workspace could not refresh.", openWorkspace: "Open workbench",
  glance: "At a glance", close: "Close", refresh: "Refresh", failed: "Recent activity could not refresh.", loading: "Loading…",
  silent: "Silent tasks", recent: "Recent tasks", more: "Show more", less: "Show less", unread: "Unread", requests: "Pull requests", openFailed: "The pull request could not be opened.",
  routineUpdateFailed: "The routine could not be updated. Check its current status before trying again.",
  computers: "Computer", outputs: "Outputs", here: "Home computer", online: "Online", offline: "Offline", offlineCount: "{count} offline computers", computersFailed: "Computers could not refresh. Retry."
};
const chinese: typeof english = {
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
