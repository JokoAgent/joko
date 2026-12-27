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
    await vi.advanceTimersByTimeAsync(45_000);
    await expect(expired).resolves.toBe(Status.EXPIRED);
    expect(owner.read("new-document")).toBeUndefined();
  } finally { vi.useRealTimers(); }
});

it("shows only bounded single-line text and holds one request until the original setting is published", async () => {
  vi.useFakeTimers();
  try {
    const owner = new RemoteDesktopConsentPromptOwner();
    const publish = vi.fn();
    const lookup = vi.fn(async () => "Desk\u202e\n top");
    const input = {
      peer: "device", document: "original", signal: new AbortController().signal,
      purpose: "  See\u0000 \u2066" + "📷".repeat(198), lookup, publish,
      current: () => true, focused: () => true,
      enable: async (assertCurrent: () => void) => {
        await expect(owner.request({ ...input, peer: "second" })).resolves.toBe(Status.BUSY);
        assertCurrent();
        return true;
      }
    };
    const result = owner.request(input);
    await expect(owner.request(input)).resolves.toBe(Status.BUSY);
    const prompt = owner.read("original")!;
    expect(prompt.controllerName).toBe("Desk top");
    expect(prompt.purpose).toBe("See " + "📷".repeat(196) + "…");
    expect(owner.answer("original", prompt.requestId, true)).toBe(true);
    await expect(result).resolves.toBe(Status.ENABLED);
    await expect(owner.request({ ...input, document: "new" })).resolves.toBe(Status.BUSY);
    expect(lookup).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    const retried = owner.request(input);
    await vi.advanceTimersByTimeAsync(44_999);
    expect(owner.read("original")).toBeDefined();
    await vi.advanceTimersByTimeAsync(1);
    await expect(retried).resolves.toBe(Status.EXPIRED);
    expect(owner.read("original")).toBeUndefined();
  } finally { vi.useRealTimers(); }
});

it.each(["revoked", "replaced", "unfocused", "manual", "cancelled", "lost reply"] as const)(
  "never credits a stale approved setting when %s", async reason => {
    const owner = new RemoteDesktopConsentPromptOwner();
    const source = new AbortController();
    let current = true, focused = true, published = false;
    const lookup = vi.fn(async () => "Controller");
    const result = owner.request({
      peer: "device", document: "original", signal: source.signal, purpose: "Review", lookup,
      current: () => current, focused: () => focused,
      publish: prompt => {
        if (!prompt) return;
        if (reason === "replaced") lookup.mockResolvedValue("Different device");
        owner.answer("original", prompt.requestId, true);
      },
      enable: async assertCurrent => {
        if (reason === "revoked") current = false;
        if (reason === "unfocused") focused = false;
        if (reason === "manual") owner.cancel();
        if (reason === "cancelled") source.abort();
        assertCurrent();
        published = true;
        if (reason === "lost reply") throw new Error("Missing confirmation");
        return true;
      }
    });
    await expect(result).resolves.toBe(reason === "lost reply" ? Status.OUTCOME_UNKNOWN : Status.UNAVAILABLE);
    expect(published).toBe(reason === "lost reply");
    expect(owner.read("original")).toBeUndefined();
  }
);
