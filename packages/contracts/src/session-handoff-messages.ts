const en = { changed: "Execution changed", resumed: "Resumed the previous runtime" };
const messages: Readonly<Record<string, Readonly<typeof en>>> = {
  en,
  "zh-CN": { changed: "已切换执行器", resumed: "已恢复之前的原生会话" },
  "zh-TW": { changed: "已切換執行器", resumed: "已恢復先前的原生對話" },
  ja: { changed: "実行エンジンを切り替えました", resumed: "以前のセッションを再開しました" },
  ko: { changed: "실행 엔진이 변경됨", resumed: "이전 세션을 재개함" }
};
export function sessionHandoffMessages(locale: string): Readonly<typeof en> { return messages[locale] ?? en; }
import { RuntimeHandoffMetrics_Coverage, type RuntimeHandoffMetrics } from "./gen/joko/v1/event_pb.js";


export function sessionHandoffDetails(locale: string) {
  if (locale === "zh-CN") return {
    show: "查看交接内容", hide: "收起交接内容", loading: "正在读取交接内容",
    unavailable: "交接内容不可用", consumed: "已送入原生会话", pending: "等待发送",
  };
  return {
    show: "View handoff", hide: "Hide handoff", loading: "Loading handoff",
    unavailable: "Handoff preview is unavailable", consumed: "Sent to the runtime", pending: "Waiting to send",
  };
}

export function sessionHandoffMetricsLabel(locale: string, metrics: RuntimeHandoffMetrics): string {
  const { handoffCoverage, workLedgerCount, handoffTokens } = metrics;
  const complete = handoffCoverage === RuntimeHandoffMetrics_Coverage.COMPLETE;
  const condensed = handoffCoverage === RuntimeHandoffMetrics_Coverage.CONDENSED;
  const count = new Intl.NumberFormat(locale);
  if (locale === "zh-CN") return [
    complete ? "完整历史" : condensed ? "压缩历史" : "",
    `${count.format(workLedgerCount)} 条工作记录`, `约 ${count.format(handoffTokens)} 个 token`,
  ].filter(Boolean).join(" · ");
  return [
    complete ? "Full history" : condensed ? "Condensed history" : "",
    `${count.format(workLedgerCount)} work ${workLedgerCount === 1 ? "entry" : "entries"}`,
    `about ${count.format(handoffTokens)} tokens`,
  ].filter(Boolean).join(" · ");
}
