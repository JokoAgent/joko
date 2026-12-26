import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { translate } from "../i18n.js";
import type { ScheduleRunHistoryView } from "../model.js";
import { ScheduleRunHistoryCard } from "./ScheduleRunHistoryCard.js";

function render(patch: Partial<ScheduleRunHistoryView>, locale: "en" | "zh-CN" = "en") {
  const run: ScheduleRunHistoryView = { id: "2", runId: "gate", state: "skipped", sessionId: "",
    scheduledAt: 1, triggeredAt: 1, zeroCost: true, costAttribution: "zero", ...patch };
  return renderToStaticMarkup(<ScheduleRunHistoryCard run={run} locale={locale} t={(key, values) => translate(locale, key, values)}
    sessionAvailable onMarkRead={() => {}} onOpenTask={() => {}} onRestart={() => {}} onDelete={() => {}} />);
}

it("keeps the failed occurrence visible with its unsent catalog recheck receipt", () => {
  const preRun = { status: "passed", decision: "run", durationMs: 1, exitCode: 0, checkSucceeded: true, recheckPending: true,
    transientQuiet: true, stdoutTruncated: false, stderrTruncated: false, timedOut: false, aborted: false } as const;
  expect(render({ state: "failed", preRun, readAt: 1 })).toContain("No request was sent");
  expect(render({ state: "failed", preRun, readAt: 1 }, "zh-CN")).toContain("请求未发出");
});

it("labels an authorized PR status check separately from a hook invocation", () => {
  const preRun = { status: "skipped", decision: "skip", durationMs: 21, checkSource: "pr-status", checkSucceeded: true,
    stdoutTruncated: false, stderrTruncated: false, timedOut: false, aborted: false } as const;
  expect(render({ preRun })).toContain("Pull request status check");
  const chinese = render({ preRun }, "zh-CN");
  expect(chinese).toContain("拉取请求状态检查");
  expect(chinese).toContain("预检报告成功");
});

it("offers the timer workaround only for a GitHub hook skip and preserves ordinary output", () => {
  const skipped = { pullRequestSkipReason: "PR_HOOK_STATUS_ONLY" as const, resultText: "legacy hint" };
  const github = render({ ...skipped, pullRequestUrl: "https://github.com/jokoagent/joko/pull/42" }, "zh-CN");
  expect(github).toContain("任意状态变化");
  expect(github).not.toContain("legacy hint");
  const gitlab = render({ ...skipped, pullRequestUrl: "https://git.example/group/repo/-/merge_requests/42" });
  expect(gitlab).toContain("matching changes");
  expect(gitlab).not.toContain("Any status change");
  expect(render({ resultText: "[PR_HOOK_STATUS_ONLY] user output" })).toContain("[PR_HOOK_STATUS_ONLY] user output");
});

it("keeps an uncertain status card separate from a confirmed text delivery", () => {
  const html = render({ channelDeliveryState: "sent", cardDeliveryState: "unknown" });
  expect(html).toContain("Messaging result delivery · Sent");
  expect(html).toContain("Task status card · Delivery unconfirmed");
  expect(render({}, "zh-CN")).not.toContain("任务状态卡");
});

it("renders only validated precheck context for the original blocked check", () => {
  const preRun = { decision: "block", status: "failed", durationMs: 1, stdoutTruncated: false, stderrTruncated: false,
    timedOut: false, aborted: false, precheckScript: "deploy.py", precheckCode: "HTTP 429", precheckFailures: 4 } as const;
  expect(render({ state: "failed", preRun }, "zh-CN")).toContain("deploy.py · HTTP 429 · 连续失败 4 次");
  const invalid = render({ state: "failed", preRun: { ...preRun, precheckScript: "/private/token.py", precheckCode: "raw secret", precheckFailures: 0 } });
  expect(invalid).not.toMatch(/token.py|raw secret|consecutive failures/);
});

it("opens the original task and shows a localized plugin diagnosis for a blocked gate", () => {
  const html = render({ state: "failed", preRunSourceSessionId: "original-task", error: "fallback",
    preRun: { decision: "block", status: "failed", durationMs: 1, stdoutTruncated: false, stderrTruncated: false,
      timedOut: false, aborted: false, checkDiagnosis: "plugin-removed", checkPluginName: "@local/checks" } });
  expect(html).toContain("plugin @local/checks was uninstalled");
  expect(html).toContain("Open task");
  expect(html).not.toContain("fallback");
});
