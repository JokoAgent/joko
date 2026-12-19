import { createRouterTransport } from "@connectrpc/connect";
import { BrowserAutomationTarget, BrowserBackendFailureReason, OperationService, OperationState, SettingsService, type SubmitOperationRequest } from "@joko/contracts";
import { expect, it, vi } from "vitest";
import { browserHostReviewDialog, reviewBrowserHost } from "./browser-host-review.js";

function fixture() {
  const key = "a".repeat(64), reviewId = "pending";
  const plugin = { name: "Browser\n\u202eHelper", version: "1.0", key, extensionId: "original" };
  const browser = {
    browserProviderId: "local", automationTarget: BrowserAutomationTarget.USER_BROWSER,
    pageControlKey: key, pageControlPlugins: [plugin, { ...plugin, extensionId: "other", key: "b".repeat(64) }],
    targetSettings: [{ enabled: true }], backendHealth: { reason: BrowserBackendFailureReason.NATIVE_HOST_IN_USE,
      nativeHostConflict: { hostName: "ai.joko.browser", pageControlKey: key, reviewId } }
  };
  let original: SubmitOperationRequest | undefined;
  const submitOperation = vi.fn(async (request: SubmitOperationRequest) => {
    original = request;
    throw new Error("Dropped response");
  });
  const getOperation = vi.fn(async ({ operationId }: { operationId: string }) => ({
    operation: { operationId, mutation: original?.mutation, state: OperationState.SUCCEEDED }
  }));
  const transport = createRouterTransport(router => {
    router.service(SettingsService, { getSettings: () => ({ settings: { browsers: [browser] } }) });
    router.service(OperationService, { submitOperation, getOperation });
  });
  const abort = new AbortController();
  const review = (confirm: Parameters<typeof reviewBrowserHost>[4]) =>
    reviewBrowserHost(transport, reviewId, abort.signal, () => abort.signal.throwIfAborted(), confirm);
  return { review, abort, browser, submitOperation, getOperation };
}

it("confirms the original approved installation and recovers its exact operation after a dropped response", async () => {
  const f = fixture();
  await f.review(async current => {
    expect(current.extensionId).toBe("original");
    const prompt = browserHostReviewDialog(current, false);
    expect(prompt).toMatchObject({ defaultId: 1, cancelId: 1, buttons: ["Switch connection", "Cancel"] });
    expect(prompt.detail).toContain("Browser  Helper");
    expect(prompt.detail).toContain(current.key);
    expect(prompt.detail).toContain("ai.joko.browser");
    expect(browserHostReviewDialog(current, true).buttons).toEqual(["切换连接", "取消"]);
    return true;
  });
  expect(f.submitOperation).toHaveBeenCalledOnce();
  const input = f.submitOperation.mock.calls[0]![0];
  expect(input.mutation?.payload).toMatchObject({ case: "recoverBrowser", value: { browserProviderId: "local", nativeHostReviewId: "pending" } });
  expect(f.getOperation.mock.calls[0]![0].operationId).toBe(input.operationId);
});

it("does not submit after cancellation, a different selection, an expired review or a retired document", async () => {
  const f = fixture();
  await f.review(async () => false);
  expect(f.submitOperation).not.toHaveBeenCalled();
  for (const change of ["selection", "review", "document", "ambiguous", "disabled"]) {
    const current = fixture();
    await expect(current.review(async () => {
      if (change === "selection") current.browser.pageControlKey = "b".repeat(64);
      if (change === "review") current.browser.backendHealth.nativeHostConflict.reviewId = "different";
      if (change === "document") current.abort.abort();
      if (change === "ambiguous") current.browser.pageControlKey = "";
      if (change === "disabled") current.browser.targetSettings[0]!.enabled = false;
      return true;
    })).rejects.toBeDefined();
    expect(current.submitOperation).not.toHaveBeenCalled();
  }
});
