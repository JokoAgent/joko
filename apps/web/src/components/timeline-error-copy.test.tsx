// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { translate } from "../i18n.js";
import type { TimelineItemView } from "../model.js";
import { ErrorBlock } from "./Timeline.js";

const roots: ReturnType<typeof createRoot>[] = [];

afterEach(async () => {
  for (const root of roots.splice(0).reverse()) await act(async () => root.unmount());
  document.body.replaceChildren();
});

describe("classified timeline failure UX", () => {
  it.each(["en", "zh-CN"] as const)("identifies a request budget separately from an account limit (%s)", async locale => {
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ErrorBlock item={errorItem("REQUEST_BUDGET_EXCEEDED", "diagnostic")} locale={locale}
      t={(key, values) => translate(locale, key, values)} />));
    expect(container.querySelector(".timeline-error__message")?.textContent).toContain(locale === "en" ? "This request" : "本次请求");
    expect(container.querySelector(".timeline-error__recovery")?.textContent).toContain(translate(locale, "timeline.errorRequestBudgetRecovery"));
  });

  it.each(["en", "zh-CN"] as const)("identifies the affected ACP model without blaming a whole account (%s)", async locale => {
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    roots.push(root);
    for (const [code, key] of [["ACP_MODEL_LIMITED", "timeline.errorModelLimit"], ["ACP_OTHER_MODEL_LIMITED", "timeline.errorOtherModelLimit"]] as const) {
      await act(async () => root.render(<ErrorBlock item={errorItem(code, "diagnostic")} locale={locale}
        t={(message, values) => translate(locale, message, values)} />));
      expect(container.querySelector(".timeline-error__message")?.textContent).toContain(translate(locale, key));
      expect(container.querySelector(".timeline-error__recovery")?.textContent).toContain(translate(locale, "timeline.errorModelLimitRecovery"));
    }
  });

  it.each(["en", "zh-CN"] as const)("distinguishes model access from a missing sign-in (%s)", async locale => {
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    roots.push(root);
    for (const code of ["CODEX_MODEL_ACCESS_DENIED", "CLAUDE_CODE_MODEL_ACCESS_DENIED"]) {
      await act(async () => root.render(<ErrorBlock item={errorItem(code, "diagnostic")} locale={locale}
        t={(key, values) => translate(locale, key, values)} />));
      expect(container.querySelector(".timeline-error__message")?.textContent).toContain(locale === "en" ? "cannot access" : "无权使用");
      expect(container.querySelector(".timeline-error__recovery")?.textContent).toContain(translate(locale, "timeline.errorModelRecovery"));
    }
  });

  it.each([
    ["en", "ACP_INLINE_MEDIA_LIMIT"], ["zh-CN", "ACP_INLINE_MEDIA_LIMIT"],
    ["en", "ACP_UNREADABLE_MEDIA"], ["zh-CN", "ACP_UNREADABLE_MEDIA"]
  ] as const)("labels the original inline media continuation explicitly and excludes stale retries (%s, %s)", async (locale, code) => {
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    roots.push(root);
    const base = errorItem(code, "diagnostic");
    const item = { ...base, error: { ...base.error!, runId: "failed" } };
    const onRecovery = vi.fn();
    const render = (retryRunId: string) => act(async () => root.render(<ErrorBlock item={item} locale={locale}
      t={(key, values) => translate(locale, key, values)} onRecovery={onRecovery}
      recoveryContext={{ retryRunId, canAbort: false, canRefresh: false, canContactOwner: false, sessionAvailable: true }} />));
    await render("failed");
    expect(container.textContent).toContain(translate(locale,
      code === "ACP_UNREADABLE_MEDIA" ? "timeline.errorUnreadableMediaTitle" : "timeline.errorInlineMediaTitle"));
    expect(container.querySelector(".timeline-error__recovery")?.textContent).toBe(translate(locale, "timeline.errorInlineMediaRecovery"));
    const button = container.querySelector("button")!;
    expect(button.textContent).toBe(locale === "en" ? "Continue without media" : "不带媒体继续");
    await act(async () => button.click());
    expect(onRecovery).toHaveBeenCalledExactlyOnceWith(item.error, expect.objectContaining({ kind: "retry" }));
    await render("later");
    expect(container.querySelector("button")).toBeNull();
  });

  it("shows localized title, message, and recovery copy while keeping technical detail collapsed", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ErrorBlock item={errorItem("UPSTREAM_OVERLOAD", "redacted upstream detail")} locale="zh-CN" t={(key, values) => translate("zh-CN", key, values)} />));

    expect(container.querySelector(".timeline-error__message")?.textContent).toContain(translate("zh-CN", "timeline.errorCapacityMessage"));
    expect(container.querySelector(".timeline-error__recovery")?.textContent).toContain(translate("zh-CN", "timeline.errorCapacityRecovery"));
    expect(container.querySelector(".timeline-error header strong")?.textContent).toBe(translate("zh-CN", "timeline.errorCapacityTitle"));
    const details = container.querySelector<HTMLDetailsElement>(".timeline-error__raw");
    expect(details?.open).toBe(false);
    expect(details?.querySelector("summary")?.textContent).toBe(translate("zh-CN", "timeline.showRawError"));
    expect(details?.querySelector("code")?.textContent).toBe("UPSTREAM_OVERLOAD");
    expect(details?.querySelector("pre")?.textContent).toBe("redacted upstream detail");

    await act(async () => {
      details!.open = true;
      details!.dispatchEvent(new Event("toggle", { bubbles: false }));
    });
    expect(details?.querySelector("summary")?.textContent).toBe(translate("zh-CN", "timeline.hideRawError"));
  });

  it("keeps unknown code and message out of the visible summary and inside technical detail", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ErrorBlock item={errorItem("GENERIC_FAILURE", "ordinary failure")} locale="en" t={(key, values) => translate("en", key, values)} />));

    expect(container.querySelector(".timeline-error__message")?.textContent).toBe("The task could not continue because of an unexpected problem.");
    expect(container.querySelector(".timeline-error__recovery")?.textContent).toContain("open diagnostics");
    expect(container.querySelector(".timeline-error header strong")?.textContent).toBe("Something went wrong");
    const details = container.querySelector<HTMLDetailsElement>(".timeline-error__raw");
    expect(details?.open).toBe(false);
    expect(details?.querySelector("code")?.textContent).toBe("GENERIC_FAILURE");
    expect(details?.querySelector("pre")?.textContent).toBe("ordinary failure");
  });
});

function errorItem(code: string, message: string): TimelineItemView {
  return {
    id: `error-${code}`,
    sequence: 1n,
    kind: "error",
    createdAt: 1,
    title: code,
    text: message,
    error: { code, message, phase: "stream", severity: "retryable", retryable: true, recovery: [] }
  };
}
