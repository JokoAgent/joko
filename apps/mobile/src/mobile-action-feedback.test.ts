import { afterEach, describe, expect, it, vi } from "vitest";
import { taskActionFeedback } from "./mobile-action-feedback";

const { lookup, play } = vi.hoisted(() => ({ lookup: vi.fn(), play: vi.fn(async (_kind: string) => true) }));
vi.mock("expo-modules-core", () => ({ requireOptionalNativeModule: lookup }));
afterEach(() => {
  vi.useRealTimers();
  lookup.mockReset();
  play.mockClear();
});

describe("task feedback", () => {
  it.each(["selection", "read", "commit"] as const)("confirms %s exactly once after a successful save", kind => {
    lookup.mockReturnValue({ play });
    const stale = taskActionFeedback(kind, () => true);
    expect(stale.afterSave(false)).toBe(false);
    expect(play).not.toHaveBeenCalled();
    const receipt = taskActionFeedback(kind, () => true);
    expect(receipt.afterSave(true)).toBe(true);
    receipt.confirm();
    receipt.approved();
    receipt.confirm();
    expect(lookup).toHaveBeenCalledWith("JokoHaptics");
    expect(play).toHaveBeenCalledExactlyOnceWith(kind);
  });

  it("expires delayed and retired actions and restarts the interval only for explicit approval", () => {
    vi.useFakeTimers().setSystemTime(100);
    lookup.mockReturnValue({ play });
    let current = true;
    const action = () => taskActionFeedback("commit", () => current);
    const stale = action(), approved = action(), retired = action();
    current = false;
    retired.confirm();
    current = true;
    retired.confirm();
    vi.setSystemTime(4_101);
    stale.confirm();
    approved.approved();
    const reversed = action();
    vi.setSystemTime(4_100);
    reversed.confirm();
    expect(play).not.toHaveBeenCalled();
    vi.setSystemTime(8_101);
    approved.confirm();
    expect(play).toHaveBeenCalledExactlyOnceWith("commit");
  });

  it("leaves the result alone on unsupported, throwing and rejecting devices", () => {
    lookup.mockReturnValueOnce(null).mockImplementationOnce(() => { throw new Error("unavailable"); })
      .mockReturnValueOnce({ play: async () => { throw new Error("backgrounded"); } });
    for (let i = 0; i < 3; i++) expect(taskActionFeedback("read", () => true).afterSave(true)).toBe(true);
  });
});
