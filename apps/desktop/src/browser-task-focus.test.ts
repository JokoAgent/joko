import { createRouterTransport } from "@connectrpc/connect";
import { BrowserService } from "@joko/contracts";
import { expect, it, vi } from "vitest";
import { receiveBrowserTaskFocus } from "./browser-task-focus.js";

it.each(["open", "private", "retired", "expired"] as const)(
  "delivers a single claimed navigation to a live, non-private document (%s)", async mode => {
    const claimed = vi.fn(), completed = vi.fn(), open = vi.fn();
    let current = true;
    const transport = createRouterTransport(router => router.service(BrowserService, {
      watchBrowserTaskFocus: async function* (request) {
        expect(request.documentId).toBe("original");
        yield { requestId: "" };
        yield { requestId: "one" };
      },
      claimBrowserTaskFocus: request => {
        claimed(request.documentId, request.requestId);
        if (mode === "retired") current = false;
        return mode === "expired" ? {} : { sessionId: "original-task" };
      },
      completeBrowserTaskFocus: request => {
        completed(request.documentId, request.requestId, request.opened);
        return { resolved: true };
      }
    }));
    await receiveBrowserTaskFocus(transport, { documentId: "original", current: () => current,
      privateScreen: () => mode === "private", open }, new AbortController().signal);
    expect(claimed).toHaveBeenCalledExactlyOnceWith("original", "one");
    if (mode === "open") expect(open).toHaveBeenCalledExactlyOnceWith("original-task");
    else expect(open).not.toHaveBeenCalled();
    if (mode === "expired") expect(completed).not.toHaveBeenCalled();
    else expect(completed).toHaveBeenCalledExactlyOnceWith("original", "one", mode === "open");
  }
);
