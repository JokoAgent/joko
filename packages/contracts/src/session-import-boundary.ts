import type { ExternalHistoryImportBoundaryEvent } from "./gen/joko/v1/event_pb.js";

export function sessionImportBoundaryCopy(locale: string, boundary: ExternalHistoryImportBoundaryEvent) {
  if (locale === "zh-CN") {
    if (!boundary.finished) return { title: `导入自 ${boundary.sourceLabel} 的对话记录` };
    return { title: "导入记录结束", detail: boundary.nativeSession ? "原生会话" : "通过上下文交接继续" };
  }
  if (!boundary.finished) return { title: `Conversation imported from ${boundary.sourceLabel}` };
  return { title: "End of imported history", detail: boundary.nativeSession ? "Native session" : "Continue with a context handoff" };
}
