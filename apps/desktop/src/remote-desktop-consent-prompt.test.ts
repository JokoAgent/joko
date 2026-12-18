import { RemoteDesktopConsentStatus as Status } from "@joko/contracts";
import { expect, it, vi } from "vitest";
import { RemoteDesktopConsentPromptOwner } from "./remote-desktop-consent-prompt.js";

it("admits only the original document's decision and retires a cancelled or expired prompt", async () => {
  vi.useFakeTimers();
  try {
    const owner = new RemoteDesktopConsentPromptOwner();
    const abort = new AbortController();
    const publish = vi.fn();
    const approved = owner.ask("original", "Paired phone", "Review the original window", abort.signal, publish);
    const original = owner.read("original");
    expect(original).toMatchObject({ controllerName: "Paired phone", purpose: "Review the original window" });
    expect(owner.read("replacement")).toBeUndefined();
    expect(owner.answer("replacement", original!.requestId, true)).toBe(false);
    expect(owner.answer("original", "another-request", true)).toBe(false);
    await expect(owner.ask("original", "Another controller", "Another purpose", abort.signal, publish)).resolves.toBe(Status.BUSY);
    expect(owner.answer("original", original!.requestId, true)).toBe(true);
    await expect(approved).resolves.toBe(Status.ENABLED);
    expect(publish.mock.calls).toEqual([[original], [undefined]]);

    const cancelled = owner.ask("original", "Paired phone", "Same purpose", abort.signal, publish);
    const pending = owner.read("original");
    abort.abort();
    await expect(cancelled).resolves.toBe(Status.UNAVAILABLE);
    expect(owner.answer("original", pending!.requestId, true)).toBe(false);
    const expired = owner.ask("new-document", "Paired phone", "Other purpose", new AbortController().signal, publish);
    await vi.advanceTimersByTimeAsync(38_000);
    await expect(expired).resolves.toBe(Status.EXPIRED);
    expect(owner.read("new-document")).toBeUndefined();
  } finally { vi.useRealTimers(); }
});
